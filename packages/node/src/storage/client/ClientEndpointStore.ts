/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { EndpointStore } from "#storage/EndpointStore.js";
import { DatasourceStore } from "#storage/server/DatasourceStore.js";
import { camelize, isObject, StorageContext, StorageDriver } from "@matter/general";
import { FeatureMap, Matter } from "@matter/model";
import type { Val } from "@matter/protocol";
import { BitmapEncodedValue, encodedBitmapValue, type EndpointNumber } from "@matter/types";
import type { ClientNodeStore } from "./ClientNodeStore.js";
import { DatasourceCache } from "./DatasourceCache.js";

/**
 * The keys a cluster store uses for the FeatureMap: the attribute ID in an ID-keyed store, the name in a name-keyed one.
 */
const FEATURE_MAP_KEYS = [String(FeatureMap.id), "featureMap"];

/**
 * Storage key of the numeric FeatureMap.  The stored FeatureMap object names only the bits the model knows, and its
 * {@link BitmapEncodedValue} does not survive serialization, so the number is stored next to it.
 */
const ENCODED_FEATURE_MAP_KEY = "__featureMapEncoded__";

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
        for (const [behaviorId, behaviorValues] of this.initialValues) {
            restoreEncodedFeatureMap(behaviorId, behaviorValues);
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

function withEncodedFeatureMaps(values: Record<string, undefined | Val.Struct>) {
    let result: Record<string, undefined | Val.Struct> | undefined;
    for (const behaviorId in values) {
        const behaviorValues = values[behaviorId];
        const key = behaviorValues && FEATURE_MAP_KEYS.find(key => key in behaviorValues);
        if (behaviorValues === undefined || key === undefined) {
            continue;
        }
        result ??= { ...values };
        result[behaviorId] = {
            ...behaviorValues,
            [ENCODED_FEATURE_MAP_KEY]: encodedBitmapValue(behaviorValues[key]),
        };
    }
    return result ?? values;
}

/**
 * Attaches the stored numeric FeatureMap to the FeatureMap object.  Storage written before the number was stored
 * gets the number of the bits the standard model names, if the cluster is in that model.  That number lacks any bit
 * the model does not name until the peer reports a FeatureMap with a new data version.
 */
function restoreEncodedFeatureMap(behaviorId: string, behaviorValues: Val.Struct) {
    const stored = behaviorValues[ENCODED_FEATURE_MAP_KEY];
    delete behaviorValues[ENCODED_FEATURE_MAP_KEY];

    const key = FEATURE_MAP_KEYS.find(key => key in behaviorValues);
    const featureMap = key === undefined ? undefined : behaviorValues[key];
    if (!isObject(featureMap)) {
        return;
    }

    const encoded = typeof stored === "number" ? stored : encodedFromModel(behaviorId, featureMap);
    if (encoded !== undefined) {
        Object.defineProperty(featureMap, BitmapEncodedValue, { value: encoded });
    }
}

function encodedFromModel(behaviorId: string, featureMap: Val.Struct) {
    const clusterId = Number(behaviorId);
    const cluster = Number.isInteger(clusterId) ? Matter.clusters(clusterId) : undefined;
    if (cluster === undefined) {
        return undefined;
    }

    let encoded = 0;
    for (const feature of cluster.featureMap.children) {
        const bit = feature.constraint.value;
        if (typeof bit === "number" && featureMap[camelize(feature.title ?? feature.name)]) {
            encoded |= 2 ** bit;
        }
    }
    return encoded >>> 0;
}
