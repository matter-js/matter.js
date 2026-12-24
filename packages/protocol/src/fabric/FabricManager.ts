/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    AsyncObservable,
    BasicSet,
    Bytes,
    Construction,
    Crypto,
    Diagnostic,
    type Environment,
    Environmental,
    ImplementationError,
    type Key,
    Logger,
    MatterError,
    MatterFlowError,
    MaybePromise,
    Observable,
    type Observer,
    ObserverGroup,
    type StorageContext,
    StorageManager,
} from "@matter/general";
import { type FabricId, FabricIndex, GlobalFabricId, NodeId } from "@matter/types";
import { Fabric } from "./Fabric.js";

const logger = Logger.get("FabricManager");

/**
 * Shorten a stored fabric label that is longer than {@link Fabric.MAX_LABEL_BYTES} in UTF-8.
 *
 * Earlier versions limited the label in UTF-16 code units, so storage may hold a label that is now too long.  Returns
 * the config unchanged or a copy with the shortened label.
 */
function shortenStoredLabel(config: Fabric.Config): Fabric.Config {
    const label = Bytes.truncateUtf8(config.label, Fabric.MAX_LABEL_BYTES);
    if (label === config.label) {
        return config;
    }
    logger.warn(
        `Shortened the stored label of fabric ${config.fabricIndex} to ${Fabric.MAX_LABEL_BYTES} bytes in UTF-8: "${config.label}" is now "${label}"`,
    );
    return { ...config, label };
}

/** Specific Error for when a fabric is not found. */
export class FabricNotFoundError extends MatterError {}
export class FabricTableFullError extends MatterError {}

export class FabricManager {
    #crypto: Crypto;
    #nextFabricIndex = 1;
    readonly #fabrics = new BasicSet<Fabric>();
    readonly #fabricObservers = new Map<Fabric, ObserverGroup>();
    #initializationDone = false;
    #storage?: StorageContext;
    #events = {
        added: Observable<[fabric: Fabric]>(),
        replaced: Observable<[fabric: Fabric]>(unhandled("replacing")),
        leaving: Observable<[fabric: Fabric]>(unhandled("leaving")),
        deleting: AsyncObservable<[fabric: Fabric]>(unhandled("deleting")),
        deleted: AsyncObservable<[fabric: Fabric]>(unhandled("deleted")),
        failsafeClosed: Observable<[]>(),
    };
    #construction: Construction<FabricManager>;

    constructor(crypto: Crypto, storage?: StorageContext) {
        this.#crypto = crypto;
        this.#storage = storage;

        let construct;
        if (this.#storage === undefined) {
            construct = () => {};
        } else {
            construct = async () => {
                if (this.#storage === undefined) {
                    // Storage disabled
                    return;
                }

                const stored = await this.#storage.get<Fabric.Config[]>("fabrics", []);
                const fabrics = stored.map(shortenStoredLabel);
                for (const fabricConfig of fabrics) {
                    this.#addNewFabric(await Fabric.create(crypto, fabricConfig));
                }

                this.#nextFabricIndex = await this.#storage.get("nextFabricIndex", this.#nextFabricIndex);

                if (fabrics.some((config, index) => config !== stored[index])) {
                    try {
                        await this.#storage.set("fabrics", fabrics);
                    } catch (error) {
                        logger.warn(
                            "Could not store the shortened fabric labels, they are shortened again at the next start:",
                            error,
                        );
                    }
                }

                this.#initializationDone = true;
            };
        }

        this.#construction = Construction(this, construct);
    }

    get crypto() {
        return this.#crypto;
    }

    get construction() {
        return this.#construction;
    }

    async [Construction.construct]() {
        await this.construction;
    }

    async close() {
        await this.#construction.close();
        // Release fabric-scoped in-memory resources (ICD wakefulness timers) so they do not delay shutdown.
        for (const fabric of this.#fabrics) {
            this.#detach(fabric);
            fabric[Symbol.dispose]();
        }
    }

    static [Environmental.create](env: Environment) {
        const instance = new FabricManager(env.get(Crypto), env.get(StorageManager).createContext("fabrics"));
        env.set(FabricManager, instance);
        return instance;
    }

    get events() {
        return this.#events;
    }

    async clear() {
        await this.#construction;
        this.#nextFabricIndex = 1;
        for (const fabric of this.#fabrics) {
            this.#detach(fabric);
            fabric[Symbol.dispose]();
        }
        this.#fabrics.clear();
        await this.#storage?.clearAll();
    }

    /**
     * Test whether the fabric identified by {@link identifier} is present.
     */
    has(address: Fabric.Identifier) {
        let fabric;
        if (typeof address === "bigint") {
            fabric = this.#fabrics.get("globalId", address);
        } else {
            if (typeof address === "object") {
                address = address.fabricIndex;
            }
            fabric = this.#fabrics.get("fabricIndex", address);
        }
        return fabric !== undefined && !fabric.isDeleting;
    }

    /**
     * Obtain the fabric identified by {@link identifier}.
     *
     * Throws if the fabric is not found.
     */
    for(identifier: Fabric.Identifier) {
        let fabric;
        if (typeof identifier === "bigint") {
            fabric = this.#fabrics.get("globalId", identifier);
        } else {
            if (typeof identifier === "object") {
                identifier = identifier.fabricIndex;
            }
            fabric = this.#fabrics.get("fabricIndex", identifier);
        }

        if (fabric === undefined || fabric.isDeleting) {
            const str = typeof identifier === "bigint" ? GlobalFabricId.strOf(identifier) : `#${identifier}`;
            throw new FabricNotFoundError(
                `Fabric index ${str} ${fabric === undefined ? "does not exist" : "is deleted"}`,
            );
        }
        return fabric;
    }

    /**
     * Get the fabric identified by {@link identifier} if present.
     */
    maybeFor(identifier: Fabric.Identifier) {
        if (this.has(identifier)) {
            return this.for(identifier);
        }
    }

    allocateFabricIndex() {
        this.#construction.assert();

        for (let i = 0; i < 254; i++) {
            const fabricIndex = this.#nextFabricIndex++;
            if (this.#nextFabricIndex > 254) this.#nextFabricIndex = 1;
            if (!this.#fabrics.get("fabricIndex", FabricIndex(fabricIndex))) {
                return FabricIndex(fabricIndex);
            }
        }
        throw new FabricTableFullError("No free fabric index available.");
    }

    persistFabrics(): MaybePromise<void> {
        if (this.#storage === undefined) {
            throw new ImplementationError(
                "Fabric persistence is disabled because FabricManager constructed without storage",
            );
        }

        this.#construction.assert();

        return this.#storage.set({
            fabrics: this.fabrics.map(fabric => fabric.config),
            nextFabricIndex: this.#nextFabricIndex,
        });
    }

    addFabric(fabric: Fabric) {
        this.#construction.assert();
        this.#addNewFabric(fabric);
    }

    #addNewFabric(fabric: Fabric) {
        const { fabricIndex } = fabric;
        if (this.#fabrics.get("fabricIndex", fabricIndex)) {
            throw new MatterFlowError(`Fabric with index ${fabricIndex} already exists.`);
        }

        this.#addOrUpdateFabricEntry(fabric);

        if (this.#initializationDone) {
            this.#events.added.emit(fabric);
        }
    }

    /** Insert Fabric into the manager without emitting events */
    #addOrUpdateFabricEntry(fabric: Fabric) {
        const existing = this.#fabrics.get("fabricIndex", fabric.fabricIndex);
        if (existing) {
            this.#detach(existing);
            this.#fabrics.delete(existing);
        }

        this.#fabrics.add(fabric);

        const observers = new ObserverGroup();
        observers.on(fabric.leaving, () => this.events.leaving.emit(fabric));
        observers.on(fabric.deleting, () => this.events.deleting.emit(fabric));
        observers.on(fabric.deleted, () => this.#handleFabricDeleted(fabric));
        this.#fabricObservers.set(fabric, observers);

        fabric.persistCallback = (isUpdate = true) => {
            if (!this.#storage) {
                if (isUpdate) {
                    logger.warn(`Fabric ${fabric.fabricIndex} cannot persist because FabricManager has no storage`);
                }
                return;
            }
            const persistResult = this.persistFabrics();
            return MaybePromise.then(persistResult, () => {
                if (isUpdate) {
                    this.#events.replaced.emit(fabric); // Assume Fabric got updated when persist callback is called
                }
            });
        };
        if (this.#storage !== undefined && fabric.storage === undefined) {
            fabric.storage = this.#storage.createContext(`fabric-${fabric.fabricIndex}`);
        }
    }

    /** Stop forwarding the events of a fabric object that left the table. */
    #detach(fabric: Fabric) {
        this.#fabricObservers.get(fabric)?.close();
        this.#fabricObservers.delete(fabric);
        fabric.persistCallback = undefined;
    }

    async #handleFabricDeleted(fabric: Fabric) {
        await this.#construction;

        this.#detach(fabric);
        fabric[Symbol.dispose]();
        this.#fabrics.delete(fabric);
        if (this.#storage) {
            await this.persistFabrics();
        }
        await fabric.storage?.clearAll();
        await this.#events.deleted.emit(fabric);
    }

    [Symbol.iterator]() {
        this.#construction.assert();

        return this.fabrics[Symbol.iterator]();
    }

    get fabrics() {
        this.#construction.assert();

        return this.#fabrics.filter(fabric => !fabric.isDeleting);
    }

    get length() {
        return this.fabrics.length;
    }

    find(predicate: (fabric: Fabric) => boolean) {
        return this.fabrics.find(predicate);
    }

    map<T>(translator: (fabric: Fabric) => T) {
        return this.fabrics.map(translator);
    }

    /**
     * @deprecated Migration-only. Returns the maximum legacy per-operational-key group data counter across all fabrics,
     * so the node-global group data counter can be seeded above every previously used value. Remove once the migration
     * window has passed.
     */
    async legacyGroupDataCounterMax(): Promise<number | undefined> {
        let max: number | undefined;
        for (const fabric of this.fabrics) {
            const fabricMax = await fabric.groups.messaging.legacyGroupDataCounterMax();
            if (fabricMax !== undefined && (max === undefined || fabricMax > max)) {
                max = fabricMax;
            }
        }
        return max;
    }

    /**
     * @deprecated Migration-only. Clears the legacy per-operational-key group data counters from all fabrics after the
     * node-global counter has been seeded from them. Remove once the migration window has passed.
     */
    async clearLegacyGroupDataCounters(): Promise<void> {
        for (const fabric of this.fabrics) {
            await fabric.groups.messaging.clearLegacyGroupDataCounters();
        }
    }

    async findFabricFromDestinationId(destinationId: Bytes, initiatorRandom: Bytes) {
        this.#construction.assert();

        for (const fabric of this.#fabrics) {
            const candidateDestinationIds = await fabric.destinationIdsFor(fabric.nodeId, initiatorRandom);
            if (candidateDestinationIds.some(candidate => Bytes.areEqual(candidate, destinationId))) {
                if (fabric.isDeleting) {
                    throw new FabricNotFoundError("Fabric is deleting for CASE sigma2");
                }

                return fabric;
            }
        }

        const fabrics = this.#fabrics.map(
            fabric =>
                `#${fabric.fabricIndex} (node ID ${NodeId.strOf(fabric.nodeId)}) keys ${fabric.groups.keySets
                    .allKeysForId(0)
                    .map(({ key }) => Bytes.toHex(key))
                    .join(" & ")}`,
        );

        logger.debug(
            `No match for destination ID`,
            Diagnostic.dict({ destId: destinationId, random: initiatorRandom, ...fabrics }),
        );

        throw new FabricNotFoundError("Fabric not found for CASE sigma2");
    }

    findByKeypair(keypair: Key) {
        this.#construction.assert();

        for (const fabric of this.fabrics) {
            if (fabric.matchesKeyPair(keypair)) {
                return fabric;
            }
        }
        return undefined;
    }

    forDescriptor(descriptor: { rootPublicKey: Bytes; fabricId: FabricId }) {
        this.#construction.assert();

        return this.find(
            fabric =>
                Bytes.areEqual(fabric.rootPublicKey, descriptor.rootPublicKey) &&
                fabric.fabricId === descriptor.fabricId,
        );
    }

    /**
     * Replace a fabric by a new object for the same fabric under new operational credentials, as UpdateNOC and NOC
     * rotation produce.  The new object shares the sessions, groups, access control and ICD state of the replaced one,
     * so these stay intact and in effect throughout.
     */
    async replaceFabric(fabric: Fabric) {
        await this.#construction;

        const { fabricIndex } = fabric;
        const existingFabric = this.for(fabricIndex);
        if (existingFabric === undefined) {
            throw new FabricNotFoundError(
                `Fabric with index ${fabricIndex} cannot be replaced because it does not exist.`,
            );
        }
        if (existingFabric === fabric) {
            // Nothing changed, so it is a restore without any change
            return;
        }
        fabric.takeOverRuntimeStateOf(existingFabric);
        this.#addOrUpdateFabricEntry(fabric);

        if (this.#storage) {
            await this.persistFabrics();
        }
        this.#events.replaced.emit(fabric);
    }
}

// Log unhandled errors but do not abort deletion.  We will still likely end up with inconsistent state but should be
// less harmful (and more secure) if we allow other observers to proceed
function unhandled(what: string) {
    return (e: Error, observer: Observer) => {
        logger.error(`Unhandled error in fabric ${what} observer ${observer.name || "(anon)"}`, e);
    };
}
