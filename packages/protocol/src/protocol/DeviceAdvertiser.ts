/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Advertisement } from "#advertisement/Advertisement.js";
import type { Advertiser } from "#advertisement/Advertiser.js";
import { ServiceDescription } from "#advertisement/ServiceDescription.js";
import type { SupportedTransportsBitmap } from "#common/SupportedTransportsBitmap.js";
import type { Fabric } from "#fabric/Fabric.js";
import { FabricManager } from "#fabric/FabricManager.js";
import type { SecureSession } from "#session/SecureSession.js";
import { SessionManager } from "#session/SessionManager.js";
import {
    type Duration,
    type Environment,
    Environmental,
    Logger,
    MatterAggregateError,
    ObserverGroup,
} from "@matter/general";
import type { IcdManagement } from "@matter/types/clusters/icd-management";

const logger = Logger.get("DeviceAdvertiser");

/**
 * ICD operating mode and session intervals supplied to operational DNS-SD advertisement.
 *
 * @see {@link MatterSpecification.v161.Core} § 9.15.1.5–9.15.1.6
 */
export interface IcdAdvertisement {
    icd: IcdManagement.OperatingMode;
    /**
     * Omitted for LIT mode — a LIT ICD SHOULD NOT advertise SII.
     *
     * @see {@link MatterSpecification.v161.Core} § 9.15.1.6.2
     */
    idleInterval?: Duration;
    activeInterval: Duration;
    activeThreshold: Duration;
}

/**
 * Returns the {@link IcdAdvertisement} to use for a fabric, or `undefined` when the fabric is not ICD-managed.
 *
 * @see {@link MatterSpecification.v161.Core} § 9.15.1.6
 */
export type IcdAdvertisementProvider = (fabric: Fabric) => IcdAdvertisement | undefined;

/**
 * Interfaces the {@link DeviceAdvertiser} with other components.
 */
export interface DeviceAdvertiserContext {
    fabrics: FabricManager;
    sessions: SessionManager;
    /** Transport support bitmap for operational DNS-SD advertisement (T key). */
    supportedTransports?: SupportedTransportsBitmap;
}

/**
 * Advertises a node for commissioning (if uncommissioned) or operationally (if commissioned).
 */
export class DeviceAdvertiser {
    #context: DeviceAdvertiserContext;
    #advertisers = new Set<Advertiser>();
    #observers = new ObserverGroup();
    #isOperational = false;
    #isClosing = false;
    #commissioningService?: ServiceDescription;
    #icdAdvertisementProvider?: IcdAdvertisementProvider;

    constructor(context: DeviceAdvertiserContext) {
        this.#context = context;
        const { fabrics, sessions } = this.#context;

        // When a fabric is added, begin advertising automatically if in operational mode
        this.#observers.on(fabrics.events.added, fabric => {
            if (!this.#isOperational) {
                return;
            }

            this.#advertiseFabric(fabric, "startup");
        });

        // When fabric is updated, we might need to adjust announcements
        this.#observers.on(fabrics.events.replaced, async fabric => {
            if (!this.#isOperational) {
                return;
            }

            // Look for update for this fabricIndex because other Ids might have changed and object is different
            const fabricIndexAdvertisements = this.#advertisements(
                ad => ad.isOperational() && ad.description.fabric.fabricIndex === fabric.fabricIndex,
            );

            // If the announcement relevant IDs are unchanged, do nothing
            if (
                fabricIndexAdvertisements.every(
                    ad =>
                        ad.isOperational() &&
                        ad.description.fabric.globalId === fabric.globalId &&
                        ad.description.fabric.nodeId === fabric.nodeId,
                )
            ) {
                return;
            }

            for (const ad of fabricIndexAdvertisements) {
                await ad.close();
            }

            this.#advertiseFabric(fabric, "startup");
        });

        // When fabric is deleted, cancel any active advertisement
        this.#observers.on(fabrics.events.deleting, fabric => {
            Advertisement.cancelAll(this.#advertisements(ad => ad.isOperational() && ad.description.fabric === fabric));
        });

        // When an operational session is established, notify relevant advertisers so they can stop advertising if so
        // configured
        this.#observers.on(sessions.sessions.added, session => {
            const fabricIndex = session.fabric?.fabricIndex;
            const fabric = fabricIndex ? fabrics.maybeFor(fabricIndex) : undefined;
            if (!fabric) {
                return;
            }

            for (const advertiser of this.#advertisers) {
                const ad = advertiser.advertisementForFabric(fabric);
                if (ad) {
                    ad.serviceConnected();
                }
            }
        });

        // When a session is closed, conditionally resume broadcast
        this.#observers.on(sessions.sessions.deleted, session => {
            const fabricIndex = session.fabric?.fabricIndex;
            const fabric = fabricIndex ? fabrics.maybeFor(fabricIndex) : undefined;

            // If this was an operational connection, readvertise if we're no longer connected to the peer
            if (fabric) {
                if (fabric.hasSessionForPeer(session.peerNodeId)) {
                    return;
                }

                for (const advertiser of this.#advertisers) {
                    const ad = advertiser.advertisementForFabric(fabric);
                    if (ad) {
                        ad.serviceDisconnected();
                    }
                }

                return;
            }

            // Only PASE sessions (commissioning sessions) should resume commissioning advertisement.
            // CASE sessions on fabrics being deleted (decommissioning teardown) must NOT trigger
            // commissionable re-advertisement.  The factory reset following decommissioning of the
            // last fabric will advertise at the appropriate time.
            if (!session.isPase) {
                return;
            }

            // If we're in commissioning mode, resume advertising for commissioning
            this.#startCommissioningAdvertisement();
        });

        // Trigger retransmission broadcast on retry
        this.#observers.on(sessions.retry, session => {
            if (!session.isSecure || !(session as SecureSession).fabric) {
                return;
            }

            // Each time we retry a transmission, also trigger retry broadcast for associated fabric
            this.#advertiseFabric(session.associatedFabric, "retransmit");
        });

        this.#observers.on(this.#context.sessions.subscriptionsChanged, (session, subscription) => {
            if (this.#isOperational && subscription.isTerminated && session.fabric !== undefined) {
                logger.debug(`Subscription ended, re-announce`);
                this.#advertiseFabric(session.fabric, "reconnect");
            }
        });
    }

    /** Set the transport support bitmap for operational advertisements. */
    set supportedTransports(value: SupportedTransportsBitmap | undefined) {
        this.#context.supportedTransports = value;
    }

    /**
     * Register a per-fabric ICD advertisement provider.
     *
     * The provider is called each time an operational advertisement is built for a fabric.  Pass `undefined` to remove
     * a previously registered provider; non-ICD nodes need not register one.
     *
     * @see {@link MatterSpecification.v161.Core} § 9.15.1.6
     */
    setIcdAdvertisementProvider(provider: IcdAdvertisementProvider | undefined) {
        this.#icdAdvertisementProvider = provider;
    }

    /**
     * Close the current operational advertisement for a fabric and rebuild it.
     *
     * Call this whenever the ICD operating mode or intervals change so that DNS-SD reflects the new state.
     *
     * @see {@link MatterSpecification.v161.Core} § 9.15.1.6
     */
    async refreshOperationalAdvertisement(fabric: Fabric) {
        if (!this.#isOperational || this.#isClosing) {
            return;
        }

        const ads = this.#advertisements(
            ad => ad.isOperational() && ad.description.fabric.fabricIndex === fabric.fabricIndex,
        );

        for (const ad of ads) {
            await ad.close();
        }

        // "startup" runs the full announcement burst so a record-content change is observed reliably; a single
        // "retransmit" packet could be lost.
        this.#advertiseFabric(fabric, "startup");
    }

    toString() {
        return "DeviceAdvertiser";
    }

    static [Environmental.create](env: Environment) {
        const instance = new DeviceAdvertiser({
            fabrics: env.get(FabricManager),
            sessions: env.get(SessionManager),
        });
        env.set(DeviceAdvertiser, instance);
        return instance;
    }

    /**
     * Advertise the device as commissionable.
     */
    enterCommissioningMode(description: ServiceDescription.Commissionable) {
        this.#commissioningService = description;
        this.#startCommissioningAdvertisement();
    }

    /**
     * Begin automatic broadcast for commissioning if in commissionable mode.
     */
    #startCommissioningAdvertisement() {
        if (this.#isClosing) {
            return;
        }

        if (this.#commissioningService === undefined) {
            return;
        }

        for (const advertiser of this.#advertisers) {
            advertiser.advertise(this.#commissioningService, "startup");
        }
    }

    /**
     * Cease advertising the device as commissionable.
     */
    exitCommissioningMode() {
        if (!this.#commissioningService) {
            return;
        }

        this.#commissioningService = undefined;
        return Advertisement.closeAll(this.#advertisements(ad => ad.isCommissioning()));
    }

    /**
     * Advertise the device as operational.
     */
    enterOperationalMode() {
        if (this.#isOperational || this.#isClosing) {
            return;
        }

        this.#isOperational = true;

        this.#startOperationalAdvertisement();
    }

    /**
     * Begin automatic broadcast for fabrics if in operational mode.
     */
    #startOperationalAdvertisement() {
        if (!this.#isOperational || this.#isClosing) {
            return;
        }

        const fabricsAdvertised = new Set(
            this.#advertisements(ad => ad.isOperational()).map(
                ad => (ad as Advertisement<ServiceDescription.Operational>).description.fabric,
            ),
        );

        for (const fabric of this.#context.fabrics) {
            if (!fabricsAdvertised.has(fabric)) {
                this.#advertiseFabric(fabric, "startup");
            }
        }
    }

    /**
     * Cease advertising the device as operational.
     */
    exitOperationalMode() {
        if (!this.#isOperational) {
            return;
        }

        this.#isOperational = false;

        Advertisement.cancelAll(this.#advertisements(ad => ad.isOperational()));
    }

    /**
     * Reset automatic advertisement.
     *
     * This is useful when there is a network change.
     */
    restartAdvertisement() {
        this.#startCommissioningAdvertisement();
        this.#startOperationalAdvertisement();
    }

    async close() {
        this.#isClosing = true;
        this.#observers.close();
        await this.clearAdvertisers();
    }

    hasAdvertiser(advertiser: Advertiser) {
        return this.#advertisers.has(advertiser);
    }

    addAdvertiser(advertiser: Advertiser) {
        this.#advertisers.add(advertiser);
    }

    async deleteAdvertiser(advertiser: Advertiser) {
        this.#advertisers.delete(advertiser);
        await advertiser.close();
    }

    async clearAdvertisers() {
        const advertisers = [...this.#advertisers];
        this.#advertisers.clear();
        await MatterAggregateError.allSettled(advertisers.map(advertiser => advertiser.close()));
    }

    #advertiseFabric(fabric: Fabric, event: Advertiser.BroadcastEvent) {
        if (this.#isClosing) {
            return;
        }

        // An ICD-managed fabric governs its own advertised intervals (a LIT ICD deliberately omits SII); only otherwise
        // do the node's session intervals apply.
        const { idleInterval, activeInterval, activeThreshold } = this.#context.sessions.sessionParameters;
        const intervals = this.#icdAdvertisementProvider?.(fabric) ?? { idleInterval, activeInterval, activeThreshold };

        for (const advertiser of this.#advertisers) {
            if (event === "startup") {
                // For startup events where we have active subscriptions somewhere on the fabric, we just convert
                // into "retransmit" to send out one ping for client convenience
                if (
                    this.#context.sessions
                        .sessionsForFabricIndex(fabric.fabricIndex)
                        .some(session => session.subscriptions.size > 0)
                ) {
                    event = "retransmit";
                }
            }

            advertiser.advertise(
                ServiceDescription.Operational({ fabric, tcp: this.#context.supportedTransports, ...intervals }),
                event,
            );
        }
    }

    #advertisements(predicate?: (ad: Advertisement) => boolean) {
        return [...this.#advertisers].flatMap(advertiser =>
            predicate ? advertiser.filter(predicate) : [...advertiser.advertisements],
        );
    }
}
