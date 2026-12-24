/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Certificate } from "#certificate/kinds/Certificate.js";
import { Icac } from "#certificate/kinds/Icac.js";
import { Noc } from "#certificate/kinds/Noc.js";
import { Rcac } from "#certificate/kinds/Rcac.js";
import { FabricGroups, GROUP_SECURITY_INFO } from "#groups/FabricGroups.js";
import { FabricIcd } from "#icd/FabricIcd.js";
import { FabricAccessControl } from "#interaction/FabricAccessControl.js";
import { PeerAddress } from "#peer/PeerAddress.js";
import { FabricChangedError, FabricRemovedError } from "#peer/PeerCommunicationError.js";
import type { MessageExchange } from "#protocol/MessageExchange.js";
import type { SecureSession } from "#session/SecureSession.js";
import {
    AsyncObservable,
    type BinaryKeyPair,
    Bytes,
    CertificateError,
    type Crypto,
    DataWriter,
    Diagnostic,
    Endian,
    ImplementationError,
    InternalError,
    type Key,
    Logger,
    MatterError,
    MatterFlowError,
    type MaybePromise,
    PrivateKey,
    type StorageContext,
} from "@matter/general";
import {
    CaseAuthenticatedTag,
    FabricId,
    type FabricIndex,
    GlobalFabricId,
    GroupId,
    NodeId,
    StatusResponse,
    type VendorId,
} from "@matter/types";

const logger = Logger.get("Fabric");

export class PublicKeyError extends MatterError {}

export type ExposedFabricInformation = {
    fabricIndex: FabricIndex;
    fabricId: FabricId;
    nodeId: NodeId;
    rootNodeId: NodeId;
    rootVendorId: VendorId;
    label: string;
};

export class Fabric {
    readonly #crypto: Crypto;
    readonly fabricIndex: FabricIndex;
    readonly fabricId: FabricId;
    readonly nodeId: NodeId;
    readonly rootNodeId: NodeId;
    readonly globalId: GlobalFabricId;
    #rootPublicKey?: Bytes;
    #rootVendorId: VendorId;
    readonly rootCert: Bytes;
    readonly identityProtectionKey: Bytes;
    readonly operationalIdentityProtectionKey: Bytes;
    readonly intermediateCACert: Bytes | undefined;
    readonly operationalCert: Bytes;
    readonly #keyPair: Key;
    #sessions = new Set<SecureSession>();
    #groups: FabricGroups;
    #icd?: FabricIcd;
    #accessControl: FabricAccessControl;

    readonly #leaving = AsyncObservable<[]>();
    readonly #deleting = AsyncObservable<[]>();
    readonly #deleted = AsyncObservable<[]>();

    #vidVerificationStatement?: Bytes;
    #vvsc?: Bytes;
    #label: string;
    #persistCallback: ((isUpdate?: boolean) => MaybePromise<void>) | undefined;
    #storage?: StorageContext;
    #isDeleting?: boolean;
    #deletePromise?: Promise<void>;

    /**
     * Create a fabric synchronously.
     *
     * Certain derived fields that require async crypto operations to compute must be supplied here.  Use {@link create}
     * to populate these fields automatically.
     */
    constructor(crypto: Crypto, config: Fabric.ConstructorConfig) {
        this.#crypto = crypto;
        this.fabricIndex = config.fabricIndex;
        this.fabricId = config.fabricId;
        this.nodeId = config.nodeId;
        this.rootNodeId = config.rootNodeId;
        if ("operationalId" in config) {
            this.globalId = GlobalFabricId(config.operationalId);
        } else {
            this.globalId = config.globalId;
        }
        this.#rootPublicKey = config.rootPublicKey;
        this.#rootVendorId = config.rootVendorId;
        this.rootCert = config.rootCert;
        this.identityProtectionKey = config.identityProtectionKey;
        this.operationalIdentityProtectionKey = config.operationalIdentityProtectionKey;
        this.intermediateCACert = config.intermediateCACert;
        this.operationalCert = config.operationalCert;
        this.#vidVerificationStatement = config.vidVerificationStatement;
        this.#vvsc = config.vvsc;
        this.#label = config.label;
        this.#keyPair = PrivateKey(config.keyPair);
        this.#accessControl = new FabricAccessControl(this);
        this.#groups = new FabricGroups(this);
    }

    /**
     * Create a fabric.
     *
     * This async creation path populates derived fields that require async crypto operations to compute.
     */
    static async create(crypto: Crypto, config: Fabric.Config) {
        let { globalId, operationalIdentityProtectionKey } = config;

        // Compute global ID if not passed as config
        if (globalId === undefined) {
            const caKey = config.rootPublicKey ?? Rcac.publicKeyOfTlv(config.rootCert);
            globalId = await GlobalFabricId.compute(crypto, config.fabricId, caKey);
        }

        // Compute operational IPK if not passed as config
        if (operationalIdentityProtectionKey === undefined) {
            operationalIdentityProtectionKey = await crypto.createHkdfKey(
                config.identityProtectionKey,
                Bytes.fromBigInt(globalId, 8),
                GROUP_SECURITY_INFO,
            );
        }

        return new Fabric(crypto, {
            ...config,
            globalId,
            operationalIdentityProtectionKey,
        });
    }

    get crypto() {
        return this.#crypto;
    }

    /**
     * Obtain configuration required to recreate fabric.
     *
     * TODO - we currently use this for persistence; remove when we move to OperationalCredentials as "source of truth"
     */
    get config(): Fabric.SyncConfig {
        const config = {
            fabricIndex: this.fabricIndex,
            fabricId: this.fabricId,
            nodeId: this.nodeId,
            rootNodeId: this.rootNodeId,
            globalId: this.globalId,
            rootPublicKey: this.rootPublicKey,
            keyPair: this.#keyPair.keyPair,
            rootVendorId: this.rootVendorId,
            rootCert: this.rootCert,
            identityProtectionKey: this.identityProtectionKey,
            operationalIdentityProtectionKey: this.operationalIdentityProtectionKey,
            intermediateCACert: this.intermediateCACert,
            operationalCert: this.operationalCert,
            vidVerificationStatement: this.vidVerificationStatement,
            label: this.#label,
        };

        // Backwards compatibility
        (config as unknown as { operationalId: Bytes }).operationalId = Bytes.fromBigInt(this.globalId, 8);

        return config;
    }

    get label() {
        return this.#label;
    }

    async setLabel(label: string) {
        if (Bytes.utf8Length(label) > Fabric.MAX_LABEL_BYTES) {
            throw new ImplementationError(
                `Fabric label is ${Bytes.utf8Length(label)} bytes long in UTF-8, the maximum is ${Fabric.MAX_LABEL_BYTES}.`,
            );
        }
        if (this.#label === label) {
            return;
        }
        this.#label = label;
        await this.persist();
    }

    get vidVerificationStatement() {
        return this.#vidVerificationStatement;
    }

    async updateVendorVerificationData(
        vendorId: VendorId | undefined,
        vidVerificationStatement: Bytes | undefined,
        vvsc: Bytes | undefined,
    ) {
        if (vvsc !== undefined && this.intermediateCACert !== undefined) {
            throw new StatusResponse.InvalidCommandError("A VVSC is only allowed without an ICAC.");
        }

        if (vidVerificationStatement !== undefined) {
            if (vidVerificationStatement.byteLength === 0) {
                this.#vidVerificationStatement = undefined;
            } else if (vidVerificationStatement.byteLength === 85) {
                // VERIFICATION_STATEMENT_SIZE
                this.#vidVerificationStatement = vidVerificationStatement;
            } else {
                throw new StatusResponse.ConstraintErrorError("VID Verification Statement must be 0 or 85 bytes long.");
            }
        }
        if (vendorId !== undefined) {
            this.#rootVendorId = vendorId;
        }
        if (vvsc !== undefined) {
            if (vvsc.byteLength === 0) {
                this.#vvsc = undefined;
            } else {
                this.#vvsc = vvsc;
            }
        }
        logger.notice(
            "Updated Vendor Verification Data for Fabric",
            this.#rootVendorId,
            this.#vidVerificationStatement,
            this.#vvsc,
        );
        await this.persist();
    }

    get vvsc() {
        return this.#vvsc;
    }

    get rootPublicKey() {
        if (this.#rootPublicKey === undefined) {
            this.#rootPublicKey = Rcac.publicKeyOfTlv(this.rootCert);
        }
        return this.#rootPublicKey;
    }

    get rootVendorId() {
        return this.#rootVendorId;
    }

    set storage(storage: StorageContext) {
        this.#storage = storage;
        this.#groups.storage = storage;
    }

    get storage(): StorageContext | undefined {
        return this.#storage;
    }

    get groups() {
        return this.#groups;
    }

    get icd() {
        if (this.#icd === undefined) {
            this.#icd = new FabricIcd(this.#crypto);
        }
        return this.#icd;
    }

    /**
     * Take over the runtime state of {@link previous}, the object this one replaces for the same fabric: sessions,
     * groups, access control, ICD state and the storage context.  Both objects then share the same instances.  Sessions
     * still bound to {@link previous} see every change to groups, access control and ICD state, and deleting, leaving
     * or replacing either object closes the sessions bound to both.  The derived group keys depend on the root, fabric
     * ID and IPK, so these must be unchanged.
     */
    takeOverRuntimeStateOf(previous: Fabric) {
        if (
            this.globalId !== previous.globalId ||
            !Bytes.areEqual(this.identityProtectionKey, previous.identityProtectionKey)
        ) {
            throw new ImplementationError(
                `Fabric ${this.fabricIndex} can only be replaced by new operational credentials under the same root, fabric ID and IPK`,
            );
        }
        this.#sessions = previous.#sessions;
        this.#groups = previous.#groups;
        this.#accessControl = previous.#accessControl;
        this.#icd = previous.icd;
        this.#storage = previous.#storage;
    }

    /**
     * Release in-memory resources that must not outlive the fabric — currently the ICD wakefulness timers, which would
     * otherwise keep firing and delay node shutdown.  Does not delete or unpersist the fabric.
     *
     * The instances are shared with replaced objects of the same fabric, so only `FabricManager` disposes.
     */
    [Symbol.dispose](): void {
        this.#icd?.close();
        this.#icd = undefined;
    }

    /**
     * True when this fabric has controller-role ICD peers whose Check-Ins we receive. Lets inbound Check-In processing
     * skip fabrics with no receive path — in particular a pure ICD device, which holds only device-role registrations
     * (it sends Check-Ins, never receives them) and must not trial-decrypt inbound Check-In messages.
     */
    get icdActive() {
        return this.#icd?.hasPeers === true;
    }

    /** Record a message received from a peer, for its ICD wakefulness. */
    notePeerActive(peerNodeId: NodeId) {
        this.#icd?.notePeerActive(peerNodeId);
    }

    get accessControl() {
        return this.#accessControl;
    }

    get publicKey() {
        return this.#keyPair.publicKey;
    }

    get isDeleting() {
        return !!this.#isDeleting;
    }

    get leaving() {
        return this.#leaving;
    }

    get deleting() {
        return this.#deleting;
    }

    get deleted() {
        return this.#deleted;
    }

    sign(data: Bytes) {
        return this.crypto.signEcdsa(this.#keyPair, data);
    }

    async verifyCredentials(operationalCert: Bytes, intermediateCACert?: Bytes) {
        const rootCert = Rcac.fromTlv(this.rootCert);
        const nocCert = Noc.fromTlv(operationalCert);
        const icaCert = intermediateCACert !== undefined ? Icac.fromTlv(intermediateCACert) : undefined;
        if (icaCert !== undefined) {
            // Validate ICACertificate against Root Certificate
            await icaCert.verify(this.#crypto, rootCert);
        }
        // Validate NOC Certificate against ICA Certificate
        await nocCert.verify(this.#crypto, rootCert, icaCert);
    }

    matchesFabricIdAndRootPublicKey(fabricId: FabricId, rootPublicKey: Bytes) {
        return this.fabricId === fabricId && Bytes.areEqual(this.rootPublicKey, rootPublicKey);
    }

    matchesKeyPair(keyPair: Key) {
        return (
            Bytes.areEqual(this.#keyPair.publicKey, keyPair.publicKey) &&
            Bytes.areEqual(this.#keyPair.privateKey, keyPair.privateKey)
        );
    }

    #generateSalt(nodeId: NodeId, random: Bytes) {
        const writer = new DataWriter(Endian.Little);
        writer.writeByteArray(random);
        writer.writeByteArray(this.rootPublicKey);
        writer.writeUInt64(this.fabricId);
        writer.writeUInt64(nodeId);
        return writer.toByteArray();
    }

    /**
     * Returns the destination IDs for a given nodeId, random value and optional groupId. When groupId is provided, it
     * returns the time-wise valid operational keys for that groupId.
     */
    async currentDestinationIdFor(nodeId: NodeId, random: Bytes) {
        return this.#crypto.signHmac(this.groups.keySets.currentKeyForId(0).key, this.#generateSalt(nodeId, random));
    }

    /**
     * Returns the destination IDs for a given nodeId, random value and optional groupId. When groupId is provided, it
     * returns all operational keys for that groupId.
     */
    async destinationIdsFor(nodeId: NodeId, random: Bytes) {
        const salt = this.#generateSalt(nodeId, random);
        // Check all keys of keyset 0 - typically it is only the IPK
        const destinationIds = this.groups.keySets.allKeysForId(0).map(({ key }) => this.#crypto.signHmac(key, salt));
        return await Promise.all(destinationIds);
    }

    addSession(session: SecureSession) {
        this.#sessions.add(session);
    }

    deleteSession(session: SecureSession) {
        this.#sessions.delete(session);
    }

    /**
     * Whether an established session with {@link peerNodeId} exists in this fabric, closing sessions included.  A
     * session whose handshake still runs does not count.
     */
    hasSessionForPeer(peerNodeId: NodeId) {
        for (const session of this.#sessions) {
            if (session.peerNodeId === peerNodeId && !session.isEstablishing) {
                return true;
            }
        }
        return false;
    }

    set persistCallback(callback: ((isUpdate?: boolean) => MaybePromise<void>) | undefined) {
        // TODO Remove "isUpdate" parameter as soon as the fabric scoped data are removed from here/legacy API gets removed
        this.#persistCallback = callback;
    }

    /**
     * Handles actions when a fabric got replaced.
     *
     * It flushes subscriptions to ensure fabric updates are reported and closes sessions.
     */
    async replaced(currentExchange?: MessageExchange) {
        for (const session of [...this.#sessions]) {
            await session.initiateClose(async () => {
                await session.closeSubscriptions(true);
            });
            await session.initiateForceClose({ cause: new FabricChangedError(), currentExchange });
        }
    }

    /**
     * Gracefully exit the fabric.
     *
     * Devices should use this to cleanly exit a fabric.  It flushes subscriptions to ensure the "leave" event emits
     * and closes sessions.
     */
    async leave(currentExchange?: MessageExchange) {
        await this.#leaving.emit();

        for (const session of [...this.#sessions]) {
            await session.initiateClose(async () => {
                await session.closeSubscriptions(true);
            });
        }

        await this.delete(currentExchange);
    }

    /**
     * Permanently remove the fabric.
     *
     * Does not emit the leave event.
     */
    async delete(currentExchange?: MessageExchange): Promise<void> {
        if (this.#deletePromise !== undefined) {
            // Lifecycle fires once; still honor this caller's currentExchange for session close.
            await this.#closeSessions(currentExchange);
            await this.#deletePromise;
            return;
        }

        this.#isDeleting = true;

        this.#deletePromise = this.#delete(currentExchange);
        await this.#deletePromise;
    }

    async #delete(currentExchange?: MessageExchange) {
        await this.#deleting.emit();
        await this.#closeSessions(currentExchange);
        await this.#deleted.emit();
    }

    async #closeSessions(currentExchange?: MessageExchange) {
        for (const session of [...this.#sessions]) {
            await session.initiateForceClose({ cause: new FabricRemovedError(), currentExchange });
        }
    }

    persist(isUpdate = true) {
        return this.#persistCallback?.(isUpdate);
    }

    get externalInformation(): ExposedFabricInformation {
        return {
            fabricIndex: this.fabricIndex,
            fabricId: this.fabricId,
            nodeId: this.nodeId,
            rootNodeId: this.rootNodeId,
            rootVendorId: this.rootVendorId,
            label: this.#label,
        };
    }

    addressOf(nodeId: NodeId): PeerAddress {
        return PeerAddress({ fabricIndex: this.fabricIndex, nodeId });
    }

    groupAddressOf(groupId: GroupId) {
        GroupId.assertGroupId(groupId);

        return PeerAddress({ fabricIndex: this.fabricIndex, nodeId: NodeId.fromGroupId(groupId) });
    }
}

export class FabricBuilder {
    #crypto: Crypto;
    #keyPair: PrivateKey;
    #rootVendorId?: VendorId;
    #rootCert?: Bytes;
    #intermediateCACert?: Bytes;
    #operationalCert?: Bytes;
    #fabricId?: FabricId;
    #nodeId?: NodeId;
    #rootNodeId?: NodeId;
    #identityProtectionKey?: Bytes;
    #vidVerificationStatement?: Bytes;
    #vvsc?: Bytes;
    #fabricIndex?: FabricIndex;
    #label = "";

    constructor(crypto: Crypto, key: PrivateKey) {
        this.#crypto = crypto;
        this.#keyPair = key;
    }

    static async create(crypto: Crypto) {
        return new FabricBuilder(crypto, await crypto.createKeyPair());
    }

    get publicKey() {
        return this.#keyPair.publicKey;
    }

    get fabricIndex() {
        return this.#fabricIndex;
    }

    createCertificateSigningRequest() {
        return Certificate.createCertificateSigningRequest(this.#crypto, this.#keyPair);
    }

    async setRootCert(rootCert: Bytes) {
        const root = Rcac.fromTlv(rootCert);
        await root.verify(this.#crypto);
        this.#rootCert = rootCert;
        return this;
    }

    get rootCert() {
        return this.#rootCert;
    }

    async setOperationalCert(operationalCert: Bytes, intermediateCACert?: Bytes) {
        if (this.#rootCert === undefined) {
            throw new MatterFlowError("Root certificate needs to be set first");
        }
        const verified = await this.#verifyOperationalCert(this.#rootCert, operationalCert, intermediateCACert);
        this.#installOperationalCert(operationalCert, verified);
        return this;
    }

    /**
     * Take over the data of {@link fabric} and install a new NOC for it, as UpdateNOC and NOC rotation do.  The NOC
     * must chain to the fabric's root and carry its fabric ID.
     *
     * @see {@link MatterSpecification.v161.Core} § 11.18.6.9.1
     */
    async updateOperationalCert(fabric: Fabric, operationalCert: Bytes, intermediateCACert?: Bytes) {
        const verified = await this.#verifyOperationalCert(fabric.rootCert, operationalCert, intermediateCACert);
        if (verified.fabricId !== fabric.fabricId) {
            throw new CertificateError(
                `Operational certificate is for fabric ID ${verified.fabricId}, but fabric ${fabric.fabricIndex} has fabric ID ${fabric.fabricId}`,
            );
        }

        this.#rootVendorId = fabric.rootVendorId;
        this.#rootNodeId = fabric.rootNodeId;
        this.#identityProtectionKey = fabric.identityProtectionKey;
        this.#rootCert = fabric.rootCert;
        this.#vidVerificationStatement = fabric.vidVerificationStatement;
        this.#vvsc = fabric.vvsc;
        this.#label = fabric.label;
        this.#installOperationalCert(operationalCert, verified);
        return this;
    }

    async #verifyOperationalCert(rootCertBytes: Bytes, operationalCert: Bytes, intermediateCACert?: Bytes) {
        if (intermediateCACert !== undefined && intermediateCACert.byteLength === 0) {
            intermediateCACert = undefined;
        }
        const {
            subject: { nodeId, fabricId, caseAuthenticatedTags },
            ellipticCurvePublicKey,
        } = Noc.fromTlv(operationalCert).cert;
        logger.debug(
            "Installing operational certificate",
            Diagnostic.dict({ nodeId: NodeId.strOf(nodeId), fabricId, caseAuthenticatedTags }),
        );
        if (caseAuthenticatedTags !== undefined) {
            CaseAuthenticatedTag.validateNocTagList(caseAuthenticatedTags);
        }

        if (!Bytes.areEqual(ellipticCurvePublicKey, this.#keyPair.publicKey)) {
            throw new PublicKeyError("Operational certificate does not match public key");
        }

        const rootCert = Rcac.fromTlv(rootCertBytes);
        const nocCert = Noc.fromTlv(operationalCert);
        const icaCert = intermediateCACert !== undefined ? Icac.fromTlv(intermediateCACert) : undefined;
        if (icaCert !== undefined) {
            await icaCert.verify(this.#crypto, rootCert);
        }
        await nocCert.verify(this.#crypto, rootCert, icaCert);

        return { fabricId: FabricId(fabricId), nodeId, intermediateCACert };
    }

    #installOperationalCert(
        operationalCert: Bytes,
        verified: { fabricId: FabricId; nodeId: NodeId; intermediateCACert?: Bytes },
    ) {
        this.#operationalCert = operationalCert;
        this.#intermediateCACert = verified.intermediateCACert;
        this.#fabricId = verified.fabricId;
        this.#nodeId = verified.nodeId;
    }

    setRootVendorId(rootVendorId: VendorId) {
        this.#rootVendorId = rootVendorId;
        return this;
    }

    setRootNodeId(rootNodeId: NodeId) {
        this.#rootNodeId = rootNodeId;
        return this;
    }

    setIdentityProtectionKey(key: Bytes) {
        this.#identityProtectionKey = key;
        return this;
    }

    setLabel(label: string) {
        if (Bytes.utf8Length(label) > Fabric.MAX_LABEL_BYTES) {
            throw new ImplementationError(
                `Fabric label is ${Bytes.utf8Length(label)} bytes long in UTF-8, the maximum is ${Fabric.MAX_LABEL_BYTES}.`,
            );
        }
        this.#label = label;
        return this;
    }

    get globalId() {
        if (this.#fabricId === undefined || this.#rootCert === undefined) {
            throw new MatterFlowError("Node Operational Data needs to be set first.");
        }
        return GlobalFabricId.compute(this.#crypto, this.#fabricId, Rcac.publicKeyOfTlv(this.#rootCert));
    }

    get nodeId() {
        return this.#nodeId;
    }

    get fabricId() {
        return this.#fabricId;
    }

    get keyPair() {
        return this.#keyPair;
    }

    async build(fabricIndex: FabricIndex) {
        if (this.#fabricIndex !== undefined) throw new InternalError("FabricBuilder can only be built once");
        if (this.#rootNodeId === undefined) throw new InternalError("rootNodeId needs to be set");
        if (this.#rootVendorId === undefined) throw new InternalError("vendorId needs to be set");
        if (this.#rootCert === undefined) throw new InternalError("rootCert needs to be set");
        if (this.#identityProtectionKey === undefined) throw new InternalError("identityProtectionKey needs to be set");
        if (this.#operationalCert === undefined || this.#fabricId === undefined || this.#nodeId === undefined)
            throw new InternalError("operationalCert needs to be set");

        this.#fabricIndex = fabricIndex;

        return await Fabric.create(this.#crypto, {
            fabricIndex: this.#fabricIndex,
            fabricId: this.#fabricId,
            nodeId: this.#nodeId,
            rootNodeId: this.#rootNodeId,
            keyPair: this.#keyPair,
            rootVendorId: this.#rootVendorId,
            rootCert: this.#rootCert,
            identityProtectionKey: this.#identityProtectionKey, // Epoch Key
            intermediateCACert: this.#intermediateCACert,
            operationalCert: this.#operationalCert,
            vidVerificationStatement: this.#vidVerificationStatement,
            vvsc: this.#vvsc,
            label: this.#label,
        });
    }
}

export namespace Fabric {
    /**
     * The longest fabric label in UTF-8 bytes.
     *
     * @see {@link MatterSpecification.v161.Core} § 11.18.4.5
     */
    export const MAX_LABEL_BYTES = 32;

    /**
     * Configuration required to initialize a fabric.
     */
    export type Config = {
        fabricIndex: FabricIndex;
        fabricId: FabricId;
        nodeId: NodeId;
        rootNodeId: NodeId;
        keyPair: BinaryKeyPair;
        rootVendorId: VendorId;
        rootCert: Bytes;
        identityProtectionKey: Bytes;
        vidVerificationStatement?: Bytes;
        vvsc?: Bytes;
        intermediateCACert: Bytes | undefined;
        operationalCert: Bytes;
        label: string;

        // These are derived; Fabric.create() will generate if necessary
        rootPublicKey?: Bytes;
        globalId?: GlobalFabricId;
        operationalIdentityProtectionKey?: Bytes;
    };

    /**
     * Configuration required to initialize a fabric without asynchronous crypto operations.
     */
    export type SyncConfig = Config & {
        operationalIdentityProtectionKey: Bytes;
        globalId: GlobalFabricId;
    };

    /**
     * Configuration passed to fabric constructor.
     *
     * Provides deprecated fields for backwards compatibility.
     */
    export type ConstructorConfig = Omit<SyncConfig, "globalId"> &
        (
            | {
                  globalId: GlobalFabricId;
              }
            | {
                  /** @deprecated */
                  operationalId: Bytes;
              }
        );

    /**
     * An object that may be used to identify a fabric.
     */
    export type Identifier = FabricIndex | GlobalFabricId | { fabricIndex: FabricIndex };
}
