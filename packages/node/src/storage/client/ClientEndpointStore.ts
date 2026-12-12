/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { memberValueOf } from "#behavior/state/managed/MemberKeys.js";
import { EndpointStore } from "#storage/EndpointStore.js";
import { DatasourceStore } from "#storage/server/DatasourceStore.js";
import { isObject, StorageContext, StorageDriver } from "@matter/general";
import { FeatureMap } from "@matter/model";
import type { Val } from "@matter/protocol";
import { BitmapEncodedValue, encodedBitmapValue, type EndpointNumber } from "@matter/types";
import type { ClientNodeStore } from "./ClientNodeStore.js";
import { DatasourceCache } from "./DatasourceCache.js";

/**
 * Storage key of the encoded FeatureMap.  The stored FeatureMap object names only the bits the model knows, and its
 * {@link BitmapEncodedValue} is lost in serialization, so the encoded value is stored with it.
 */
const ENCODED_FEATURE_MAP_KEY = "__encodedFeatureMap__";

export class ClientEndpointStore extends EndpointStore {
    #owner: ClientNodeStore;
    #number: EndpointNumber;
    #caches = new Set<DatasourceCache>();

    constructor(owner: ClientNodeStore, number: EndpointNumber, storage: StorageContext) {
        super(storage);
        this.#owner = owner;
        this.#number = number;
    }

    get number() {
        return this.#number;
    }

    override set(values: Record<string, undefined | Val.Struct>, sharedTx?: StorageDriver.Transaction) {
        return super.set(withEncodedFeatureMaps(values), sharedTx);
    }

    override async load() {
        await super.load();
        for (const behaviorValues of this.initialValues.values()) {
            restoreEncodedFeatureMap(behaviorValues);
        }
    }

    /**
     * Shortcut to persisted peer address so we can use in logging prior to full initialization.
     */
    get peerAddress() {
        return this.initialValues.get("commissioning")?.["peerAddress"];
    }

    /**
     * Create a {@link Datasource.ExternallyMutableStore} for a behavior.
     */
    createStoreForBehavior(behaviorId: string) {
        const initialValues = this.consumeInitialValues(behaviorId);
        const cache = new DatasourceCache({
            writer: this.#owner.write,
            nodeId: this.#owner.id,
            endpointNumber: this.#number,
            behaviorId,
            initialValues,
            localWriter: this.#owner.localWriter,
            buffer: this.#owner.buffer,
        });
        this.#caches.add(cache);
        return cache;
    }

    override async erase() {
        for (const cache of this.#caches) {
            cache.discard();
        }
        this.#caches.clear();
        await super.erase();
    }

    /**
     * Create a {@link Datasource.PersistentStore} for a behavior that does not track a remote cluster.
     */
    createStoreForLocalBehavior(behaviorId: string) {
        const initialValues = this.consumeInitialValues(behaviorId);
        return DatasourceStore(this, behaviorId, initialValues);
    }
}

function featureMapOf(behaviorValues: Val.Struct) {
    return memberValueOf(behaviorValues, FeatureMap.id, "featureMap");
}

/**
 * Adds the encoded FeatureMap to each behavior whose values hold a FeatureMap.  For a FeatureMap without an encoded
 * value the key is undefined, so the store deletes the stored value, which would no longer match.
 */
function withEncodedFeatureMaps(values: Record<string, undefined | Val.Struct>) {
    let result: Record<string, undefined | Val.Struct> | undefined;
    for (const behaviorId in values) {
        const behaviorValues = values[behaviorId];
        const featureMap = behaviorValues && featureMapOf(behaviorValues);
        if (featureMap === undefined) {
            continue;
        }
        result ??= { ...values };
        result[behaviorId] = {
            ...behaviorValues,
            [ENCODED_FEATURE_MAP_KEY]: encodedBitmapValue(featureMap),
        };
    }
    return result ?? values;
}

/**
 * Attaches the stored encoded FeatureMap to the FeatureMap object.
 *
 * Storage written before the encoded FeatureMap was stored has none.  The data version of such a cluster is dropped, so
 * the next subscription reads the cluster without a data version filter and the encoded FeatureMap is stored then.
 * Otherwise a peer whose cluster data never changes would never report the FeatureMap again.
 */
function restoreEncodedFeatureMap(behaviorValues: Val.Struct) {
    const stored = behaviorValues[ENCODED_FEATURE_MAP_KEY];
    delete behaviorValues[ENCODED_FEATURE_MAP_KEY];

    const featureMap = featureMapOf(behaviorValues);
    if (!isObject(featureMap) || encodedBitmapValue(featureMap) !== undefined) {
        return;
    }

    if (typeof stored === "number") {
        Object.defineProperty(featureMap, BitmapEncodedValue, { value: stored });
    } else {
        delete behaviorValues[DatasourceCache.VERSION_KEY];
    }
}
