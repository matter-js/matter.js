/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    Bytes,
    deepCopy,
    Diagnostic,
    Entropy,
    ImplementationError,
    InternalError,
    isDeepEqual,
    isObject,
    Lifetime,
    Logger,
    MaybePromise,
    Observable,
    Transaction,
} from "@matter/general";
import { AttributeModel, DataModelPath, Metatype, SecretRedaction, ValueModel } from "@matter/model";
import { AccessControl, ExpiredReferenceError, hasRemoteActor, Val, ValidateError } from "@matter/protocol";
import { encodedBitmapValue } from "@matter/types";
import { RootSupervisor } from "../../supervision/RootSupervisor.js";
import type { Supervision } from "../../supervision/Supervision.js";
import { GlobalConfig, LocalConfig } from "../../supervision/SupervisionConfig.js";
import { ValueSupervisor } from "../../supervision/ValueSupervisor.js";
import { StateType } from "../StateType.js";
import type { ValReference } from "./ValReference.js";

const logger = Logger.get("Datasource");

const FEATURES_KEY = "__features__";

/**
 * Whether key is store metadata rather than a state member.  Stores convey metadata such as {@link FEATURES_KEY} and
 * the client cache's version alongside values; the datasource must not mistake either for a member of the schema.
 */
function isMetadataKey(key: string) {
    return key.startsWith("__");
}

/**
 * Whether key is a member id, in the only spelling under which id keys are produced (canonical decimal, as emitted
 * by memberKeyFor for members that define an id, persistentKeys and externalSet).
 */
function isIdKey(key: string) {
    return /^(0|[1-9]\d*)$/.test(key);
}

/**
 * Remove a state instance's schema-member value slots, keeping non-member helper fields (e.g. backing data for a
 * Val.properties implementation).  The constructor must run — skipping it via Object.create would leave
 * private-field brands uninstalled — so field initializers execute and the member slots are stripped afterwards.
 */
function stripMemberValues(values: Val.Struct, members: Set<string>) {
    for (const key of Object.keys(values)) {
        if (members.has(key)) {
            delete values[key];
        }
    }
    return values;
}

/**
 * Keep the persisted values that validate under the supervisor's current feature set and drop the rest.
 *
 * A dropped value falls back to its default, and other values may reference it in their conformance or constraints,
 * so validation restarts after each drop.  Stored keys that are no longer persistent are dropped as well.
 *
 * Fields validate individually against the stored values and defaults, without supervision config.  A rule that
 * references a value initialization sets sees that value's default; choice conformance across fields is left to the
 * validation that follows initialization.
 */
function reconcileStoredValues(
    supervisor: RootSupervisor,
    path: DataModelPath,
    { base, stored }: { base: Val.Struct; stored: Val.Struct },
) {
    const validators = new Map<string, ValueSupervisor.Validate | undefined>();
    for (const member of supervisor.membersOf(supervisor.schema)) {
        // Mirrors the struct validator, which leaves these to lower levels
        const skip = AttributeModel.isGlobal(member) || (member.isDeprecated && !member.type);
        validators.set(member.propertyName, skip ? undefined : supervisor.get(member).validate);
    }

    const persistent = supervisor.persistentKeys();
    const kept = { ...stored };
    const discarded = new Map<string, string>();
    const session: ValueSupervisor.LocalActorSession = { transaction: viewTx };

    const discard = (key: string, reason: string) => {
        delete kept[key];
        discarded.set(key, reason);
    };

    for (const key in kept) {
        if (!isMetadataKey(key) && !persistent.has(key)) {
            discard(key, "not persistent");
        }
    }

    revalidate: while (true) {
        const siblings = { ...base, ...kept };
        for (const key in kept) {
            const validate = validators.get(key);
            if (validate === undefined) {
                continue;
            }
            try {
                validate(kept[key], session, { path: path.at(key), siblings, choices: {} });
            } catch (e) {
                if (!(e instanceof ValidateError)) {
                    throw e;
                }
                discard(key, e.message);
                continue revalidate;
            }
        }
        return { kept, discarded };
    }
}

/**
 * Shorten stored strings that are longer than their constraint's maximum in UTF-8 bytes.
 *
 * Earlier versions counted string lengths in UTF-16 code units, so storage may hold a string that was valid then and is
 * too long now.  Without this step the value fails validation after initialization and the behavior does not start.
 * Only a numeric maximum is handled.  Strings within lists and structs are shortened as well.  The shortened values
 * are stored with the next write of the datasource; until then each load shortens them again.
 *
 * Returns the stored values, with each changed top-level value copied, and the keys of the changed values.
 */
function shortenStoredStrings(supervisor: RootSupervisor, path: DataModelPath, stored: Val.Struct) {
    /**
     * @param listMax the entry limit a containing list states, such as the 32 of "max 10[max 32]"
     * @param secretContainer a containing value the model marks as secret
     */
    const shorten = (
        schema: ValueModel,
        value: unknown,
        location: DataModelPath,
        listMax?: unknown,
        secretContainer?: ValueModel,
    ): unknown => {
        secretContainer ??= schema.effectiveIsSecret ? schema : undefined;

        switch (schema.effectiveMetatype) {
            case Metatype.string: {
                const limits = [schema.effectiveConstraint.max, listMax].filter(max => typeof max === "number");
                if (typeof value !== "string" || !limits.length) {
                    return value;
                }
                const max = Math.min(...limits);
                const shortened = Bytes.truncateUtf8(value, max);
                if (shortened !== value) {
                    const redactWith = secretContainer ?? schema;
                    logger.warn(
                        `Shortened the stored value of ${location} to ${max} bytes in UTF-8:`,
                        SecretRedaction.redact(redactWith, value),
                        "is now",
                        SecretRedaction.redact(redactWith, shortened),
                    );
                }
                return shortened;
            }

            case Metatype.array: {
                const entry = schema.listEntry;
                if (!Array.isArray(value) || entry === undefined) {
                    return value;
                }
                const listMax = schema.effectiveConstraint.entry?.max;
                const entries = value.map((item, index) =>
                    shorten(entry, item, location.at(index), listMax, secretContainer),
                );
                return entries.some((item, index) => item !== value[index]) ? entries : value;
            }

            case Metatype.object: {
                if (!isObject(value)) {
                    return value;
                }
                let result: Record<string, unknown> | undefined;
                for (const member of supervisor.membersOf(schema)) {
                    const key = member.propertyName;
                    if (!(key in value)) {
                        continue;
                    }
                    const shortened = shorten(member, value[key], location.at(key), undefined, secretContainer);
                    if (shortened !== value[key]) {
                        (result ??= { ...value })[key] = shortened;
                    }
                }
                return result ?? value;
            }

            default:
                return value;
        }
    };

    let values = stored;
    const changed = new Set<string>();
    for (const member of supervisor.membersOf(supervisor.schema)) {
        const key = member.propertyName;
        if (!(key in stored)) {
            continue;
        }
        const shortened = shorten(member, stored[key], path.at(key));
        if (shortened !== stored[key]) {
            if (values === stored) {
                values = { ...stored };
            }
            values[key] = shortened;
            changed.add(key);
        }
    }
    return { values, changed };
}

// Once-per-act() guard for local sessions (frozen — can't set interactionStarted on the session).
const localInteractionBeginEmitted = new WeakSet<object>();

const viewTx = Transaction.open("offline-view", Lifetime.process, "ro");

/**
 * Datasource manages the canonical root of a state tree.  The "state" property of a Behavior is a reference to a
 * Datasource.
 *
 * Datasources maintain a version number and triggers change events.  If modified in a transaction they compute changes
 * and persist values as necessary.
 */
export interface Datasource<T extends StateType = StateType> extends Transaction.Resource {
    /**
     * Create a managed version of the source data.
     */
    reference(session: ValueSupervisor.Session): InstanceType<T>;

    /**
     * The data's version.
     */
    readonly version: number;

    /**
     * Advance {@link version}, which Matter requires to move with the data a report carries.
     *
     * Does nothing where the version belongs to someone else: a client node's version is whatever the peer reported,
     * so it advances only when a data report says so.
     */
    advanceVersion(): void;

    /**
     * Advance {@link version} only where one of these properties is served from an accessor, as declared by
     * {@link Val.Dynamic}.  Use this where a stored property's own commit already advanced the version, so advancing
     * again would count one change twice.
     */
    advanceVersionFor(props: string[]): void;

    /**
     * Validate values against the schema.
     */
    validate(session: ValueSupervisor.Session, values?: Val.Struct): void;

    /**
     * Release resources.
     */
    close(): void;

    /**
     * Obtain a read-only view of values.
     */
    readonly view: InstanceType<T>;

    /**
     * Path used in diagnostic messages.
     */
    location: AccessControl.Location;

    /**
     * Events registered for this Datasource
     */
    events: Datasource.Events;
}

/**
 * Create a new datasource.
 */
export function Datasource<const T extends StateType = StateType>(options: Datasource.Options<T>): Datasource<T> {
    return new DatasourceImpl(options) as Datasource as Datasource<T>;
}

export namespace Datasource {
    /**
     * Datasource events.
     */
    export type Events = {
        interactionBegin?: Observable<[context?: ValueSupervisor.Session], MaybePromise>;
        interactionEnd?: Observable<[context?: ValueSupervisor.Session], MaybePromise>;
        stateChanged?: Observable<[context?: ValueSupervisor.Session], MaybePromise>;
    } & {
        [K in `${string}$Changing` | `${string}$Changed`]: Observable<Parameters<ValueObserver>, MaybePromise>;
    };

    /**
     * Datasource configuration options.
     */
    export interface Options<T extends StateType = StateType> {
        /**
         * The JS class for the root value.
         */
        type: T;

        /**
         * The manager used to manage and validate values.
         */
        supervisor: RootSupervisor;

        /**
         * Data model location, used for access control and diagnostics.
         */
        location: AccessControl.Location;

        /**
         * Used to generate initial version numbers.
         */
        entropy: Entropy;

        /**
         * Events triggered automatically.
         *
         * Events named "fieldName$Changing", if present, emit before changes commit.  Events named "fieldName$Changed",
         * if present, emit after field changes commit.
         */
        events?: Events;

        /**
         * Default values.  These defaults override default properties in the state class but not values persisted in
         * the store.
         */
        defaults?: Val.Struct;

        /**
         * Optional storage for non-volatile values: a {@link PersistentStore}, or an {@link ExternallyMutableStore}
         * for the values of a remote node.
         */
        store?: PersistentStore | ExternallyMutableStore;

        /**
         * Adjusts persisted values in an outdated format, see {@link Behavior.migrate}.  Does not apply to values that
         * mirror a remote node.
         */
        migrate?: (values: Val.Struct) => void;

        /**
         * The object that owns the datasource.  This is passed as the "owner" parameter to {@link Val.Dynamic}.
         */
        owner?: any;

        /**
         * The internal key used for storage of attributes and struct properties.  Defaults to name.  If set to ID but
         * the schema has no ID, uses name instead.
         *
         * For structs we also support the other key (id or name) for input, but always write using the preferred key.
         */
        primaryKey?: ValReference.PrimaryKey;

        /**
         * Optional callback, invoked when properties change.
         */
        onChange?: (attrs: string[]) => MaybePromise<void>;
    }

    /**
     * What every store of a {@link Datasource} holds.
     */
    export interface Store {
        /**
         * Initial values must be loaded beforehand.  That allows the behavior to initialize synchronously.
         */
        initialValues?: Val.Struct;
    }

    /**
     * A {@link Store} the datasource writes changed values to.
     */
    export interface PersistentStore extends Store {
        /**
         * Updates the values.
         *
         * This is a patch operation.  Only properties present are modified. Properties that are present but set to
         * undefined are deleted.
         */
        set(transaction: Transaction, values: Val.Struct): Promise<void>;
    }

    /**
     * A {@link Store} that holds cached values of a remote node, which may mutate independently from the datasource.
     *
     * The datasource proposes a write to the remote node in two steps: {@link prepare} decides whether the values may
     * go to the remote node, and the step it returns sends them.
     */
    export interface ExternallyMutableStore extends Store {
        /**
         * Decide whether a transaction may propose {@link values} to the remote node, and return the step that sends
         * them in commit phase one.
         *
         * Invoked once per commit cycle, after pre-commit settled and before any participant's commit phase one, so a
         * refusal rejects the commit before any remote node receives a write.  Must complete synchronously and must
         * not write.
         *
         * The values are TLV-encoded only when the returned step sends them, so a value the encoder cannot write fails in
         * commit phase one, when another remote node may already have received its write.
         *
         * @param path the path of the values, for a refusal
         * @throws WriteError to refuse the values.  Any other error, such as an `InternalError`, passes through the same
         * way.  Either rejects the commit and rolls the transaction back.
         * @see {@link Transaction.Participant.settled}
         */
        prepare(values: Val.Struct, path: DataModelPath): ExternallyMutableStore.Send;

        /**
         * Refuse every change of the values when the remote node takes no writes through this store.  The datasource
         * asks before it applies a change and before it joins the transaction, so the refusal comes where the change
         * is made; {@link ValReference.assertWritable} states which checks run before and after.  Must not write.
         *
         * @param path the path of the values, for the refusal
         * @throws an error that says why the remote node takes no writes
         */
        assertWritable(path: DataModelPath): void;

        /**
         * Apply values the peer reported.
         *
         * Uses the same patch semantics as {@link PersistentStore.set}, but the values are the peer's own and take
         * effect at once.  A write instead goes through {@link prepare} and leaves the local values unchanged until the
         * peer accepts them.  The values apply in memory before this first awaits, so a write the peer answers while
         * they are still being stored sees them.  Resolves once they are stored locally or queued for storage, also when storing them failed;
         * the result then carries that failure for the caller to report.  Their change notifications may follow later,
         * when notifications of an earlier change are still held; do not await them.
         */
        externalSet(values: Val.StructMap): Promise<ExternallyMutableStore.Applied>;

        /**
         * The datasource consuming this store's data.  Installed by the datasource when it binds to the store.
         */
        consumer?: ExternallyMutableStore.Consumer;

        /**
         * Current values, preferring the live consumer over {@link Store.initialValues}.  Reflects up-to-date
         * data while a consumer is attached, where {@link Store.initialValues} may be absent.
         */
        currentValues?: Val.Struct;

        /**
         * The current version of the data.
         */
        version: number;

        /**
         * Forget the version so the next read requests the full data instead of only changes since that version.
         */
        invalidateVersion?(): void;

        /**
         * Forget the version in memory and in storage.  Resolves once storage holds the unknown version.
         */
        forgetVersion(): Promise<void>;

        /**
         * Reclaim values from the datasource so a rebuilt datasource re-seeds from live data rather than defaults.
         */
        reclaimValues?(): void;

        /**
         * Discard the store's values, including any persisted copy.
         */
        erase?(): MaybePromise<void>;
    }

    export namespace ExternallyMutableStore {
        /**
         * Sends prepared values to the remote node in commit phase one of {@link transaction}.  The local values stay
         * unchanged until the remote node accepts them.
         */
        export interface Send {
            (transaction: Transaction): MaybePromise<void>;
        }

        /**
         * The result of {@link ExternallyMutableStore.externalSet}.
         */
        export interface Applied {
            /**
             * The error that kept the values from being stored locally, if any.  A failure thrown as `undefined` is
             * not reported.
             */
            persistFailure?: unknown;
        }

        export function is(store?: PersistentStore | ExternallyMutableStore): store is ExternallyMutableStore {
            return store !== undefined && "externalSet" in store;
        }

        /**
         * Interface the datasource exposes to its external store for change integration and value access.
         */
        export interface Consumer {
            /**
             * Apply externally-sourced values to the datasource's managed state now.
             *
             * Returns the function that announces the changes, or undefined if nothing changed.  It logs a failing
             * {@link Datasource.Options.onChange} or event emit and goes on; it never throws.
             */
            integrate(values: Val.StructMap): undefined | (() => MaybePromise<void>);

            /**
             * Read current values for the specified keys.
             */
            readValues(keys: Set<string>): Val.Struct;

            /**
             * Read a non-destructive copy of all current values.
             */
            snapshot(): Val.Struct;

            /**
             * Release all values from the datasource, transferring ownership back to the store.
             */
            releaseValues(): Val.Struct;
        }
    }

    /**
     * The version we report until we've recorded a version.
     */
    export const UNKNOWN_VERSION = -1;

    export interface ValueObserver {
        (value: Val, oldValue: Val, context?: ValueSupervisor.Session): void;
    }
}

/**
 * Detail on all active references associated with the datasource.
 */
interface SessionContext {
    managed: Val.Struct;
    onChange(oldValues: Val.Struct): void;
}

/**
 * Changes that are applied during a commit (computed post-commit).
 */
interface CommitChanges {
    notifications: Array<{
        event: Observable<any[], MaybePromise>;
        params: Parameters<Datasource.ValueObserver> | [context?: ValueSupervisor.Session];
    }>;
    changeList: Set<string>;
}

/**
 * Internal implementation of the Datasource interface.  Combines what was previously separate Internals state and
 * Datasource object literal into a single class with shared prototype methods.
 */
const NoProperties: ReadonlySet<string> = new Set();

class DatasourceImpl implements Datasource, Datasource.ExternallyMutableStore.Consumer {
    // From Datasource.Options
    type;
    supervisor;
    location;
    entropy;
    store?: Datasource.PersistentStore | Datasource.ExternallyMutableStore;
    owner?: any;
    onChange?: (attrs: string[]) => MaybePromise<void>;

    // Computed state
    primaryKey: ValReference.PrimaryKey;
    version: number;
    manageVersion: boolean;
    events: Datasource.Events;
    sessions?: Map<ValueSupervisor.Session, SessionContext>;
    featuresKey?: string;
    featuresKeyPersisted?: boolean;

    /**
     * Persisted keys dropped when reconciling stored values with {@link featuresKey}.  They must be deleted in the
     * same write that persists the features key, unless that write sets them again.
     */
    discardedStoreKeys?: string[];

    /**
     * Store keys {@link Datasource.Options.migrate} changed.  The next persisted write stores their current values.
     */
    migratedStoreKeys?: Set<string>;

    /**
     * Keys of the members a persisted store keeps.  A mirror sends what a session assigned instead.
     */
    storeFields: Set<string>;
    supervisionConfig?: GlobalConfig;

    /**
     * {@link store} when it is a {@link Datasource.ExternallyMutableStore}, i.e. the values are a copy of a remote
     * node's values and a write goes to that node rather than to local persistence.
     */
    readonly remoteStore?: Datasource.ExternallyMutableStore;

    /**
     * True when the datasource has a {@link remoteStore}.
     *
     * A validation error of a value sent to the remote node is left to the device, and a session of our own server
     * node sees a fabric-scoped list unfiltered, as its fabric is not one of the remote node.
     */
    get mirrorsRemote() {
        return this.remoteStore !== undefined;
    }

    observedInteractions?: Set<
        | NonNullable<ValueSupervisor.RemoteActorSession["interactionComplete"]>
        | NonNullable<ValueSupervisor.LocalActorSession["interactionComplete"]>
    >;

    #values: Val.Struct;
    #changedEventIndex?: Map<string, undefined | Datasource.Events[`${string}$Changed`]>;
    #readOnlyView?: InstanceType<StateType>;

    constructor(options: Datasource.Options) {
        this.type = options.type;
        this.supervisor = options.supervisor;
        this.location = options.location;
        this.entropy = options.entropy;
        this.store = options.store;
        if (Datasource.ExternallyMutableStore.is(options.store)) {
            this.remoteStore = options.store;
        }
        this.owner = options.owner;
        this.onChange = options.onChange;
        this.primaryKey = options.primaryKey === "id" ? "id" : "name";
        this.events = options.events ?? {};

        // Initialize values.  An id-keyed datasource mirrors a peer, whose reports are the only source of values:
        // the state class's name-keyed field initializers must not survive, or they masquerade as reported data
        const values = new options.type() as Val.Struct;
        if (this.primaryKey === "id") {
            stripMemberValues(values, options.supervisor.memberNames);
        }

        let storedValues = options.store?.initialValues;
        if (storedValues !== undefined && options.migrate !== undefined && !this.mirrorsRemote) {
            storedValues = this.#migrate(options.migrate, storedValues);
        }

        if (storedValues !== undefined && !this.mirrorsRemote) {
            const { values, changed } = shortenStoredStrings(options.supervisor, options.location.path, storedValues);
            storedValues = values;
            for (const key of changed) {
                (this.migratedStoreKeys ??= new Set()).add(key);
            }
        }

        if (options.supervisor.featureMap.children.length) {
            this.featuresKey = [...options.supervisor.supportedFeatures].join(",");
            const storedFeaturesKey = storedValues?.[FEATURES_KEY];
            if (storedFeaturesKey !== undefined && storedValues !== undefined) {
                if (storedFeaturesKey !== this.featuresKey) {
                    if (this.mirrorsRemote) {
                        logger.warn(
                            `Ignoring persisted values for ${options.location.path} because features changed from "${storedFeaturesKey}" to "${this.featuresKey}"`,
                        );
                        storedValues = undefined;
                    } else {
                        const { kept, discarded } = reconcileStoredValues(options.supervisor, options.location.path, {
                            base: { ...values, ...options.defaults },
                            stored: storedValues,
                        });
                        storedValues = kept;
                        const change = `Features of ${options.location.path} changed from "${storedFeaturesKey}" to "${this.featuresKey}"`;
                        if (discarded.size) {
                            this.discardedStoreKeys = [...discarded.keys()];
                            logger.warn(
                                `${change}, discarded persisted values:`,
                                Diagnostic.dict(Object.fromEntries(discarded)),
                            );
                        } else {
                            logger.info(`${change}, kept all persisted values`);
                        }
                    }
                } else {
                    this.featuresKeyPersisted = true;
                }
            }
        }

        let defaults = options.defaults;
        if (this.primaryKey === "id") {
            if (defaults !== undefined) {
                // Only explicitly id-keyed defaults may seed a mirror (see PrimaryKey)
                const kept = {} as Val.Struct;
                const dropped = new Array<string>();
                for (const key in defaults) {
                    if (isIdKey(key)) {
                        kept[key] = defaults[key];
                    } else {
                        dropped.push(key);
                    }
                }
                if (dropped.length) {
                    logger.warn(
                        `Ignoring configured defaults [${dropped.join(", ")}] for ${options.location.path} because a peer's reports are the only source of values`,
                    );
                    defaults = kept;
                }
            }

            if (storedValues !== undefined) {
                // A store persisted before mirrors were id-keyed may hold peer data under property names; migrate it
                // to the canonical id slot so it stays readable (idempotent — the store itself is not rewritten)
                const ids = options.supervisor.propertyNamesAndIds;
                let migrated: Val.Struct | undefined;
                for (const key in storedValues) {
                    const id = ids.get(key);
                    if (id === undefined) {
                        continue;
                    }
                    migrated ??= { ...storedValues };
                    if (id in migrated) {
                        // The store itself is never rewritten, so this repeats every load — not warn-worthy
                        logger.debug(
                            `Discarding legacy value stored at "${key}" for ${options.location.path} because a newer value exists at its id`,
                        );
                    } else {
                        logger.debug(`Migrated stored value "${key}" to id ${id} for ${options.location.path}`);
                        migrated[id] = migrated[key];
                    }
                    delete migrated[key];
                }
                if (migrated) {
                    storedValues = migrated;
                }
            }
        }

        const initialValues = {
            ...defaults,
            ...storedValues,
        };

        for (const key in initialValues) {
            if (isMetadataKey(key)) {
                continue;
            }
            values[key] = initialValues[key];
        }

        this.#values = values;

        // Location affects security so make it immutable
        Object.freeze(options.location);

        this.version = options.entropy.randomUint32;
        this.manageVersion = true;
        this.storeFields = options.supervisor.persistentKeys(this.primaryKey);

        this.#configureExternalChanges();

        // Seed consumed into #values; release the store's copy (client stores already drop theirs on consumer attach).
        if (this.store) {
            this.store.initialValues = undefined;
        }
    }

    #migrate(migrate: (values: Val.Struct) => void, stored: Val.Struct) {
        const values: Val.Struct = {};
        const metadata: Val.Struct = {};
        for (const key in stored) {
            (isMetadataKey(key) ? metadata : values)[key] = stored[key];
        }

        const migrated = deepCopy(values);
        try {
            const result: unknown = migrate(migrated);
            if (MaybePromise.is(result)) {
                Promise.resolve(result).then(undefined, error =>
                    logger.warn(`Asynchronous migration of persisted values for ${this.location.path} failed:`, error),
                );
                throw new ImplementationError("Behavior.migrate must complete synchronously");
            }
        } catch (e) {
            logger.warn(`Ignoring the migration of persisted values for ${this.location.path} because it failed:`, e);
            return stored;
        }

        for (const key of new Set([...Object.keys(values), ...Object.keys(migrated)])) {
            if (!isDeepEqual(values[key], migrated[key])) {
                (this.migratedStoreKeys ??= new Set()).add(key);
            }
        }

        return { ...migrated, ...metadata };
    }

    // -- Datasource interface --

    toString() {
        return this.location.path.toString();
    }

    reference(session: ValueSupervisor.Session) {
        let ref = this.sessions?.get(session);
        if (!ref) {
            ref = createReference(this, this, session);
        }
        return ref.managed as InstanceType<StateType>;
    }

    close() {
        if (this.observedInteractions) {
            for (const observable of this.observedInteractions) {
                observable.off(this.interactionObserver);
            }
            this.observedInteractions = undefined;
        }

        const { store } = this;
        if (Datasource.ExternallyMutableStore.is(store) && store.consumer === this) {
            store.consumer = undefined;
        }
    }

    validate(session: ValueSupervisor.Session, values?: Val.Struct) {
        const validate = this.supervisor.validate;
        if (!validate) {
            return;
        }
        validate(values ?? this.#values, session, {
            path: this.location.path,
            config: this.supervisionConfig,
            owner: this.owner,
        });
    }

    advanceVersionFor(props: string[]) {
        if (!this.manageVersion) {
            return;
        }

        const dynamic = this.#dynamicProperties();
        if (props.some(name => dynamic.has(name))) {
            this.advanceVersion();
        }
    }

    advanceVersion() {
        if (!this.manageVersion) {
            return;
        }

        this.version++;
        if (this.version > 0xffff_ffff) {
            this.version = 0;
        }
    }

    /**
     * The properties the state serves from an accessor.  A provider decides this per call, so ask it each time rather
     * than assuming the answer holds for the life of the datasource.
     */
    #dynamicProperties(): ReadonlySet<string> {
        const values = this.#values as Val.Dynamic;
        if (!(Val.properties in values)) {
            return NoProperties;
        }

        const properties = values[Val.properties](this.owner, this.#viewSession);
        return new Set(Reflect.ownKeys(properties).filter((key): key is string => typeof key === "string"));
    }

    get view() {
        if (!this.#readOnlyView) {
            this.#readOnlyView = createReference(this, this, this.#viewSession).managed as InstanceType<StateType>;
        }
        return this.#readOnlyView as InstanceType<StateType>;
    }

    readonly #viewSession: ValueSupervisor.Session = { transaction: viewTx, supervisionMode: "global" };

    // -- Internal methods (used by RootReference) --

    get values() {
        return this.#values;
    }

    set values(newValues: Val.Struct) {
        const oldValues = this.#values;

        this.#values = newValues;

        if (this.sessions) {
            for (const context of this.sessions.values()) {
                context.onChange(oldValues);
            }
        }
    }

    interactionObserver = (session?: ValueSupervisor.Session) => {
        if (session?.interactionComplete) {
            session.interactionComplete.off(this.interactionObserver);
            this.observedInteractions?.delete(session.interactionComplete);
        }
        if (hasRemoteActor(session)) {
            session.interactionStarted = false;
        } else if (session?.interactionComplete) {
            localInteractionBeginEmitted.delete(session.interactionComplete);
        }

        const location = this.location;

        function handleObserverError(error: any) {
            logger.warn(`Error in ${location.path} observer:`, error);
        }

        if (this.events?.interactionEnd?.isObserved) {
            try {
                const result = this.events?.interactionEnd?.emit(session);
                if (MaybePromise.is(result)) {
                    return MaybePromise.then(result, undefined, handleObserverError);
                }
            } catch (e) {
                handleObserverError(e);
            }
        }
    };

    changedEventFor(key: string) {
        if (this.#changedEventIndex === undefined) {
            this.#changedEventIndex = new Map();
        } else if (this.#changedEventIndex.has(key)) {
            return this.#changedEventIndex.get(key);
        }

        const id = Number.parseInt(key);
        let event;
        if (!Number.isFinite(id)) {
            event = this.events[`${key}$Changed`];
        } else {
            const field = this.supervisor.schema.member(id);
            if (field !== undefined) {
                event = this.events[`${field.propertyName}$Changed`];
            }
        }

        this.#changedEventIndex.set(key, event);

        return event;
    }

    // -- External change handling --

    #configureExternalChanges() {
        const { store } = this;
        if (!Datasource.ExternallyMutableStore.is(store)) {
            return;
        }

        this.version = store.version;
        this.manageVersion = false;

        store.consumer = this;
    }

    // -- Datasource.ExternallyMutableStore.Consumer --

    integrate(potentialChanges: Val.StructMap) {
        const { values, store } = this;
        if (!Datasource.ExternallyMutableStore.is(store)) {
            throw new InternalError(`${this} integrated an external change without an externally mutable store`);
        }

        let changes: Map<string, unknown> | undefined;
        let oldValues: Map<string, unknown> | undefined;
        let updated: Map<string, unknown> | undefined;

        for (const [key, newValue] of potentialChanges) {
            const name = String(key);
            if (isMetadataKey(name)) {
                continue;
            }
            const difference = externalDifference(values[name], newValue);
            if (difference === "none") {
                continue;
            }
            (updated ??= new Map()).set(name, newValue);
            if (difference === "encodedValueAdded") {
                continue;
            }

            if (changes === undefined) {
                changes = new Map([[name, newValue]]);
                oldValues = new Map([[name, values[name]]]);
            } else {
                changes.set(name, newValue);
                oldValues!.set(name, values[name]);
            }
        }

        this.version = store.version;

        if (updated) {
            this.values = {
                ...this.values,
                ...Object.fromEntries(updated),
            };
        }

        if (!changes) {
            return;
        }

        const changedProps = Array.from(changes.keys());

        const announceRest = (from: number): MaybePromise<void> => {
            for (let i = from; i < changedProps.length; i++) {
                const name = changedProps[i];
                const event = this.changedEventFor(name);
                if (!event?.isObserved) {
                    continue;
                }
                const failed = (e: unknown) => {
                    logger.warn(`Error announcing a change of ${this.location.path}.${name}:`, e);
                };
                try {
                    const result = event.emit(changes.get(name), oldValues!.get(name));
                    if (MaybePromise.is(result)) {
                        return Promise.resolve(result).then(
                            () => announceRest(i + 1),
                            e => {
                                failed(e);
                                return announceRest(i + 1);
                            },
                        );
                    }
                } catch (e) {
                    failed(e);
                }
            }
        };

        return (): MaybePromise<void> => {
            const broadcastFailed = (e: unknown) => {
                logger.warn(`Error broadcasting changes of ${this.location.path}:`, e);
            };
            try {
                const result = this.onChange?.(changedProps);
                if (MaybePromise.is(result)) {
                    return Promise.resolve(result).then(
                        () => announceRest(0),
                        e => {
                            broadcastFailed(e);
                            return announceRest(0);
                        },
                    );
                }
            } catch (e) {
                broadcastFailed(e);
            }
            return announceRest(0);
        };
    }

    readValues(keys: Set<string>) {
        const result: Val.Struct = {};
        for (const key of keys) {
            if (key in this.#values) {
                result[key] = this.#values[key];
            }
        }
        return result;
    }

    snapshot() {
        return { ...this.#values };
    }

    releaseValues() {
        const { values } = this;
        this.values = {};
        return values;
    }
}

/**
 * The bulk of {@link Datasource} logic resides with this class.
 *
 * RootReference provides external access to a {@link Val.Struct} in the context of a specific session.  It implements
 * both {@link ValReference} for managed access and {@link Transaction.Participant} for transactional commit/rollback.
 */
class RootReference implements ValReference<Val.Struct>, Transaction.Participant {
    readonly primaryKey;
    subrefs?: Record<number | string, ValReference>;
    owner?: Val.Struct;
    supervisionConfig?: Supervision.Config;

    #values: Val.Struct;
    #stagedFeaturesKey = false;
    #stagedMigration = false;
    #precommitValues: Val.Struct | undefined;
    #changes: CommitChanges | undefined;

    /**
     * Containers this session cloned since its last commit or rollback; see {@link owns}.
     */
    #owned = new WeakSet<object>();

    /**
     * Keys of the members this session assigned since its last commit or rollback, whether or not the value differs.
     */
    #assigned: Set<string> | undefined;

    /**
     * Members assigned within the outermost {@link change} still running.  They join {@link #assigned} only when that
     * call succeeds, as a failing assignment undoes the nested ones it made first.
     */
    #pendingAssigned: Set<string> | undefined;

    /**
     * Whether the outermost {@link change} is running, so a nested one only notes its member as pending.
     */
    #mutating = false;

    #expired = false;
    #internals: DatasourceImpl;
    #session: ValueSupervisor.Session;
    #resource: Transaction.Resource;
    #fields: Set<string>;
    #context!: SessionContext;

    /**
     * The step the remote store prepared in {@link settled}, for this commit cycle's phase one.
     */
    #send: Datasource.ExternallyMutableStore.Send | undefined;

    /**
     * Present only on a reference to the values of a remote node.  The remote store decides on the proposal before any
     * participant's commit phase one, so a refusal by one remote node leaves every remote node of the transaction
     * unwritten.  Absent on other references, because a transaction enters its settled status only when a participant
     * has this hook.
     */
    readonly settled?: () => void;

    constructor(resource: Transaction.Resource, internals: DatasourceImpl, session: ValueSupervisor.Session) {
        this.#resource = resource;
        this.#internals = internals;
        this.#session = session;
        this.#values = internals.values;
        this.#fields = internals.supervisor.memberNames;
        this.primaryKey = internals.primaryKey;

        const transaction = session.transaction;

        // Refresh to newest values whenever the transaction commits or rolls back
        void transaction.onShared(() => {
            if (this.#values !== this.#internals.values) {
                try {
                    this.rollback();
                } catch (e) {
                    logger.warn(
                        `Error resetting reference to ${this.#internals.location.path} after reset of transaction ${transaction.via}:`,
                        e,
                    );
                }
            }
        });

        // Wire supervision config
        if (!internals.supervisionConfig) {
            internals.supervisionConfig = new GlobalConfig();
        }
        if (session.supervisionMode === "global") {
            this.supervisionConfig = internals.supervisionConfig;
        } else {
            this.supervisionConfig = new LocalConfig(internals.supervisionConfig);
        }

        const store = internals.remoteStore;
        if (store !== undefined) {
            this.settled = () => {
                const proposed = this.#proposedValues();
                this.#send = proposed === undefined ? undefined : store.prepare(proposed, internals.location.path);
            };
        }
    }

    /**
     * Complete initialization after the managed value is created.  Must be called immediately after construction.
     */
    initialize() {
        const internals = this.#internals;
        const session = this.#session;
        const transaction = session.transaction;

        this.#context = {
            managed: internals.supervisor.manage(this, session) as Val.Struct,

            onChange: (oldValues: Val.Struct) => {
                if (this.#values === oldValues) {
                    this.#values = this.#internals.values;
                    this.#refreshSubrefs("external");
                }
            },
        };

        if (transaction.isolation !== "snapshot") {
            if (!internals.sessions) {
                internals.sessions = new Map();
            }
            internals.sessions.set(session, this.#context);
        }

        // When the transaction is destroyed, decouple from the datasource and expire
        void transaction.onClose(() => {
            try {
                this.#internals.sessions?.delete(this.#session);
                this.#expired = true;
            } catch (e) {
                logger.warn(
                    `Error detaching reference to ${this.#internals.location.path} from closed transaction ${transaction.via}:`,
                    e,
                );
            }
        });

        return this.#context;
    }

    toString() {
        return `ref<${this.#resource}>`;
    }

    // -- ValReference implementation --

    get value() {
        if (this.#expired) {
            throw new ExpiredReferenceError(this.location);
        }
        return this.#values;
    }

    get expired() {
        return this.#expired;
    }

    get location() {
        return this.#internals.location;
    }

    set location(_loc: AccessControl.Location) {
        throw new ImplementationError("Root reference location is immutable");
    }

    get rootOwner() {
        return this.#internals.owner;
    }

    get mirrorsRemote() {
        return this.#internals.mirrorsRemote;
    }

    owns(container: Val) {
        return typeof container === "object" && container !== null && this.#owned.has(container);
    }

    adopt(container: Val) {
        if (typeof container === "object" && container !== null) {
            this.#owned.add(container);
        }
    }

    assertWritable() {
        if (this.#expired) {
            throw new ExpiredReferenceError(this.location);
        }
        this.#internals.remoteStore?.assertWritable(this.location.path);
    }

    change(mutator: () => void, member: string | number) {
        this.assertWritable();

        // Join the transaction
        this.#startWrite();

        // Upgrade transaction if not already exclusive
        this.#session.transaction.beginSync();

        // Clone values if we haven't already
        if (this.#values === this.#internals.values) {
            const old = this.#values;

            let keys: Iterable<string>;
            if (this.primaryKey === "id") {
                // A mirror's clone must not resurrect the state class's name-keyed field initializers — the peer's
                // reports are the only source of values
                this.#values = stripMemberValues(new this.#internals.type() as Val.Struct, this.#fields);
                keys = Object.keys(old);
            } else {
                this.#values = new this.#internals.type();
                const keySet = new Set<string>(this.#fields);
                for (const key of Object.keys(old)) {
                    keySet.add(key);
                }
                keys = keySet;
            }

            const properties = (this.#values as Val.Dynamic)[Val.properties]
                ? (this.#values as Val.Dynamic)[Val.properties](this.rootOwner, this.#session)
                : undefined;

            for (const key of keys) {
                if (properties && key in properties) {
                    // Property is dynamic anyway, so do nothing
                    continue;
                }
                this.#values[key] = old[key];
            }

            // Point subreferences to the clone
            this.#refreshSubrefs("session");
        }

        // A mutator that throws may already have changed or restored values
        try {
            if (this.#internals.mirrorsRemote) {
                this.#mutateRecording(mutator, member);
            } else {
                mutator();
            }
        } finally {
            this.#refreshSubrefs("session");
        }
    }

    /**
     * Run {@link mutator} and record {@link member} as assigned, for a mirror, which sends what was assigned rather
     * than what changed.
     */
    #mutateRecording(mutator: () => void, member: string | number) {
        if (this.#mutating) {
            mutator();
            (this.#pendingAssigned ??= new Set()).add(String(member));
            return;
        }

        this.#mutating = true;
        try {
            mutator();
        } catch (e) {
            // A failing assignment undoes the nested ones it made first
            this.#pendingAssigned = undefined;
            throw e;
        } finally {
            this.#mutating = false;
        }

        const assigned = (this.#assigned ??= new Set());
        assigned.add(String(member));
        const pending = this.#pendingAssigned;
        if (pending !== undefined) {
            this.#pendingAssigned = undefined;
            for (const key of pending) {
                assigned.add(key);
            }
        }
    }

    refresh() {
        throw new InternalError(`Cannot refresh root reference for ${this.#internals.supervisor.schema.name}`);
    }

    // -- Transaction.Participant implementation --

    /**
     * For pre-commit we trigger "fieldName$Changing" events for any fields that have changed since the previous
     * pre-commit cycle.
     *
     * Tracking data here is relatively expensive so we limit to events with registered observers.
     */
    preCommit() {
        const { events } = this.#internals;
        if (!events) {
            return false;
        }

        let mayHaveMutated = false;
        const keyIterator = Object.keys(this.#values)[Symbol.iterator]();

        const nextKey = (): MaybePromise<boolean> => {
            while (true) {
                const n = keyIterator.next();
                if (n.done) {
                    return mayHaveMutated;
                }

                const name = n.value;

                const event = events?.[`${name}$Changing`];
                if (!event?.isObserved) {
                    continue;
                }

                const change = this.#computePreCommitChange(name);
                if (change) {
                    mayHaveMutated = true;

                    const result = event.emit(change.newValue, change.oldValue, this.#session);

                    if (MaybePromise.is(result)) {
                        return result.then(nextKey);
                    }
                }
            }
        };

        return nextKey();
    }

    /**
     * For commit phase one we pass values to the store if present.  For the values of a remote node the store is the
     * remote store, and phase one runs the step the store prepared in {@link settled}.
     */
    commit1() {
        // Staging is per commit: a claim from a cycle the store refused must not be honoured by a later one
        this.#stagedFeaturesKey = false;
        this.#stagedMigration = false;

        const { store } = this.#internals;
        if (Datasource.ExternallyMutableStore.is(store)) {
            const send = this.#send;
            this.#send = undefined;
            if (send !== undefined) {
                return send(this.#session.transaction);
            }
            if (this.#proposedValues() !== undefined) {
                throw new InternalError(
                    `${this} reached commit phase one with values the remote store did not prepare`,
                );
            }
            return;
        }

        const stored = this.#computeStoredChanges();
        if (!stored) {
            return;
        }

        if (this.#internals.featuresKey !== undefined && !this.#internals.featuresKeyPersisted) {
            stored[FEATURES_KEY] = this.#internals.featuresKey;
            for (const key of this.#internals.discardedStoreKeys ?? []) {
                if (!(key in stored)) {
                    stored[key] = undefined;
                }
            }
            this.#stagedFeaturesKey = true;
        }

        const { migratedStoreKeys } = this.#internals;
        if (migratedStoreKeys !== undefined) {
            for (const key of migratedStoreKeys) {
                if (!(key in stored)) {
                    stored[key] = this.#values[key];
                }
            }
            this.#stagedMigration = true;
        }

        return store?.set(this.#session.transaction, stored);
    }

    /**
     * For commit phase two we make the working values canonical and notify listeners.
     */
    commit2() {
        this.#assigned = undefined;

        // The clones become canonical, so the next write must clone them again
        this.#owned = new WeakSet();

        // The next announcement diffs against the canonical value, which another transaction may change meanwhile
        this.#precommitValues = undefined;

        if (!this.#changes) {
            return;
        }

        this.#internals.values = this.#values;
    }

    /**
     * Post-commit logic.  Emit "changed" events.  Observers may be synchronous or asynchronous.
     */
    postCommit() {
        if (!this.#changes) {
            return;
        }

        // The store may write in its own phase two, and a failure there skips post-commit; claiming staged values any
        // earlier would leave a failed write believing they landed, and no later write would stage them again
        if (this.#stagedFeaturesKey) {
            this.#internals.featuresKeyPersisted = true;
            this.#stagedFeaturesKey = false;
        }
        if (this.#stagedMigration) {
            this.#internals.migratedStoreKeys = undefined;
            this.#stagedMigration = false;
        }

        const iterator = this.#changes.notifications[Symbol.iterator]();

        function emitChanged(): MaybePromise<void> {
            while (true) {
                const n = iterator.next();
                if (n.done) {
                    return;
                }

                const { event, params } = n.value;
                const result = event.emit(...params);
                if (MaybePromise.is(result)) {
                    return Promise.resolve(result).then(emitChanged);
                }
            }
        }

        const onChangePromise = this.#internals.onChange?.([...this.#changes.changeList]);

        if (onChangePromise) {
            return onChangePromise.then(emitChanged);
        }

        return emitChanged();
    }

    /**
     * On rollback, we just replace values and version with the canonical versions.
     */
    rollback() {
        this.#values = this.#internals.values;
        this.#assigned = undefined;
        this.#owned = new WeakSet();
        this.#send = undefined;

        // A rolled back value was never adopted, so it must not stand as the baseline the next announcement diffs
        // against
        this.#precommitValues = undefined;

        this.#refreshSubrefs("session");
    }

    // -- Private helpers --

    #startWrite() {
        const transaction = this.#session.transaction;

        transaction.addResourcesSync(this.#resource);
        transaction.addParticipants(this);
        transaction.beginSync();

        const interactionComplete = this.#session.interactionComplete;
        if (interactionComplete && !interactionComplete.isObservedBy(this.#internals.interactionObserver)) {
            let emitBegin: boolean;
            if (hasRemoteActor(this.#session)) {
                emitBegin = !this.#session.interactionStarted;
                if (emitBegin) {
                    this.#session.interactionStarted = true;
                }
            } else {
                emitBegin = !localInteractionBeginEmitted.has(interactionComplete);
                if (emitBegin) {
                    localInteractionBeginEmitted.add(interactionComplete);
                }
            }
            if (emitBegin && this.#internals.events?.interactionBegin?.isObserved) {
                const location = this.#internals.location;
                function handleBeginObserverError(error: any) {
                    logger.warn(`Error in ${location.path} observer:`, error);
                }
                try {
                    const result = this.#internals.events?.interactionBegin?.emit(this.#session);
                    if (MaybePromise.is(result)) {
                        MaybePromise.then(result, undefined, handleBeginObserverError);
                    }
                } catch (e) {
                    handleBeginObserverError(e);
                }
            }
            if (!this.#internals.observedInteractions) {
                this.#internals.observedInteractions = new Set();
            }
            this.#internals.observedInteractions.add(interactionComplete);
            interactionComplete.on(this.#internals.interactionObserver);
        }
    }

    #refreshSubrefs(cause: ValReference.RefreshCause) {
        const subrefs = this.subrefs;
        if (subrefs) {
            for (const key in subrefs) {
                subrefs[key].refresh(cause);
            }
        }
    }

    #computePreCommitChange(name: string): undefined | { newValue: unknown; oldValue: unknown } {
        let oldValue;
        if (this.#precommitValues && name in this.#precommitValues) {
            oldValue = this.#precommitValues[name];
        } else {
            oldValue = this.#internals.values[name];
        }

        const newValue = this.#values[name];
        if (isDeepEqual(oldValue, newValue)) {
            return;
        }

        if (!this.#precommitValues) {
            this.#precommitValues = {};
        }
        this.#precommitValues[name] = deepCopy(newValue);

        // Since we are notifying of data in flight, pass the managed value for "newValue" so that we validate changes
        // and subsequent listeners are updated
        return { newValue: this.#context.managed[name], oldValue };
    }

    /**
     * The values a session proposes to the remote node whose values the datasource holds, or undefined if none.
     *
     * The remote node is the only writer of its values, so nothing changes locally.  Every member this session assigned
     * goes to the remote node, also an unchanged one: the device decides, not our copy of its state.  The store settles
     * what the device accepts.
     */
    #proposedValues() {
        if (this.#internals.values === this.#values) {
            return;
        }

        let proposed: Val.Struct | undefined;
        for (const name of this.#assigned ?? []) {
            (proposed ??= {})[name] = this.#values[name];
        }
        return proposed;
    }

    /**
     * Compute the local changes of this commit and return the values that go to the store.
     */
    #computeStoredChanges() {
        this.#changes = undefined;

        if (this.#internals.values === this.#values) {
            return;
        }

        const { storeFields } = this.#internals;
        let changes: CommitChanges | undefined;
        let stored: Val.Struct | undefined;

        for (const name in this.#values) {
            const noted = this.#noteIfChanged(name, changes);
            if (noted !== undefined) {
                changes = noted;
                if (storeFields.has(name)) {
                    (stored ??= {})[name] = this.#values[name];
                }
            }
        }

        if (changes) {
            this.#internals.advanceVersion();

            if (this.#internals.events.stateChanged?.isObserved) {
                changes.notifications.push({
                    event: this.#internals.events.stateChanged,
                    params: [this.#session],
                });
            }

            this.#changes = changes;
        }

        return stored;
    }

    /**
     * Note {@link name} in {@link changes}, created on the first change, if its value changed.  Returns the changes
     * then, otherwise undefined.
     */
    #noteIfChanged(name: string, changes: CommitChanges | undefined) {
        const newval = this.#values[name];
        const oldval = this.#internals.values[name];
        if (oldval === newval || isDeepEqual(newval, oldval)) {
            return;
        }

        changes ??= { notifications: [], changeList: new Set() };
        changes.changeList.add(name);

        const event = this.#internals.changedEventFor(name);
        if (event?.isObserved) {
            changes.notifications.push({
                event,
                params: [newval, oldval, this.#session],
            });
        }

        return changes;
    }
}

function createReference(resource: Transaction.Resource, internals: DatasourceImpl, session: ValueSupervisor.Session) {
    const ref = new RootReference(resource, internals, session);
    return ref.initialize();
}

/**
 * How a reported value differs from the held one.  A bitmap with equal named fields differs only if both carry a
 * `BitmapEncodedValue` and the encoded values differ.  If only the reported one carries it, the report adds the encoded
 * value without changing what the bitmap says, so the held value stores it without an announcement.
 *
 * Only the value of the attribute itself is compared.  Managed state returns no encoded value for a bitmap inside a
 * struct or list, so no stale one can be read there.
 */
function externalDifference(oldValue: unknown, newValue: unknown): "none" | "encodedValueAdded" | "changed" {
    if (!isDeepEqual(oldValue, newValue)) {
        return "changed";
    }
    const newEncoded = encodedBitmapValue(newValue);
    if (newEncoded === undefined) {
        return "none";
    }
    const oldEncoded = encodedBitmapValue(oldValue);
    if (oldEncoded === undefined) {
        return "encodedValueAdded";
    }
    return oldEncoded === newEncoded ? "none" : "changed";
}
