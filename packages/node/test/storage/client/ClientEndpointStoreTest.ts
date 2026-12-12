/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ClientEndpointStore } from "#storage/client/ClientEndpointStore.js";
import { ClientNodeStore } from "#storage/client/ClientNodeStore.js";
import { MemoryStorageDriver, StorageContext } from "@matter/general";
import { FeatureMap } from "@matter/model";
import { Val } from "@matter/protocol";
import { BitmapEncodedValue, encodedBitmapValue, EndpointNumber } from "@matter/types";

const featureMapKey = String(FeatureMap.id);
const vendorClusterId = String(0xfff1fc01);
const onOffClusterId = "6";

function decoded(fields: Val.Struct, encoded: number) {
    Object.defineProperty(fields, BitmapEncodedValue, { value: encoded });
    return fields;
}

class InspectableEndpointStore extends ClientEndpointStore {
    loadedValuesOf(behaviorId: string) {
        return this.initialValues.get(behaviorId);
    }
}

async function endpointStoreOn(driver: MemoryStorageDriver) {
    const nodeStore = new ClientNodeStore("peer", new StorageContext(driver, ["peer"]), true);
    const endpointStore = new InspectableEndpointStore(
        nodeStore,
        EndpointNumber(1),
        new StorageContext(driver, ["peer", "endpoints", "1"]),
    );
    await endpointStore.load();
    return endpointStore;
}

async function store(behaviorId: string, values: Val.Struct) {
    const driver = MemoryStorageDriver.create();
    await (await endpointStoreOn(driver)).set({ [behaviorId]: values });
    return driver;
}

/**
 * Reloads from a copy of the storage.  The copy drops symbol-keyed properties like serialization does.
 */
async function reloadedFeatureMap(driver: MemoryStorageDriver, behaviorId: string) {
    const values = (await endpointStoreOn(driver.clone())).loadedValuesOf(behaviorId);
    expect(values).not.undefined;
    expect(Object.keys(values!)).not.contains("__encodedFeatureMap__");
    return values![featureMapKey];
}

describe("ClientEndpointStore", () => {
    describe("FeatureMap", () => {
        it("restores every bit of the FeatureMap of a cluster outside the model", async () => {
            const driver = await store(vendorClusterId, { [featureMapKey]: decoded({}, 0b1011) });
            const featureMap = await reloadedFeatureMap(driver, vendorClusterId);
            expect(featureMap).deep.equal({});
            expect(encodedBitmapValue(featureMap)).equal(0b1011);
        });

        it("restores a FeatureMap bit the model does not name", async () => {
            const fields = { lighting: true, deadFrontBehavior: false, offOnly: false };
            const driver = await store(onOffClusterId, { [featureMapKey]: decoded(fields, 1 | (1 << 20)) });
            const featureMap = await reloadedFeatureMap(driver, onOffClusterId);
            expect(featureMap).deep.equal(fields);
            expect(encodedBitmapValue(featureMap)).equal(1 | (1 << 20));
        });

        it("leaves the encoded value undefined for a FeatureMap stored without it", async () => {
            const driver = await store(onOffClusterId, { [featureMapKey]: { lighting: true, offOnly: false } });
            const featureMap = await reloadedFeatureMap(driver, onOffClusterId);
            expect(featureMap).deep.equal({ lighting: true, offOnly: false });
            expect(encodedBitmapValue(featureMap)).undefined;
        });

        it("drops the data version of a cluster whose FeatureMap is stored without its encoded value", async () => {
            const driver = await store(onOffClusterId, { [featureMapKey]: { lighting: true }, __version__: 7 });
            const values = (await endpointStoreOn(driver.clone())).loadedValuesOf(onOffClusterId);
            expect(values?.__version__).undefined;
        });

        it("keeps the data version of a cluster whose FeatureMap is stored with its encoded value", async () => {
            const driver = await store(onOffClusterId, {
                [featureMapKey]: decoded({ lighting: true }, 1),
                __version__: 7,
            });
            const values = (await endpointStoreOn(driver.clone())).loadedValuesOf(onOffClusterId);
            expect(values?.__version__).equal(7);
        });

        it("restores the encoded value of a FeatureMap in a name-keyed store", async () => {
            const driver = await store("vendorCluster", { featureMap: decoded({}, 0b1011) });
            const values = (await endpointStoreOn(driver.clone())).loadedValuesOf("vendorCluster");
            expect(encodedBitmapValue(values?.featureMap)).equal(0b1011);
        });

        it("keeps the encoded value a kept FeatureMap object has when storage holds a different one", async () => {
            const driver = await store(onOffClusterId, { [featureMapKey]: decoded({ lighting: true }, 1) });
            driver.set(["peer", "endpoints", "1", onOffClusterId], "__encodedFeatureMap__", 5);
            const values = (await endpointStoreOn(driver)).loadedValuesOf(onOffClusterId);
            expect(encodedBitmapValue(values?.[featureMapKey])).equal(1);
        });

        it("restores a FeatureMap whose object the driver kept with its encoded value", async () => {
            const driver = await store(onOffClusterId, { [featureMapKey]: decoded({ lighting: true }, 1 | (1 << 20)) });
            await (await endpointStoreOn(driver)).set({ [onOffClusterId]: { [featureMapKey]: decoded({}, 0) } });
            const values = (await endpointStoreOn(driver)).loadedValuesOf(onOffClusterId);
            expect(encodedBitmapValue(values?.[featureMapKey])).equal(0);
        });

        it("removes a stored encoded value when the FeatureMap is stored again without one", async () => {
            const driver = await store(vendorClusterId, { [featureMapKey]: decoded({}, 0b1011) });
            await (await endpointStoreOn(driver)).set({ [vendorClusterId]: { [featureMapKey]: {} } });
            expect(encodedBitmapValue(await reloadedFeatureMap(driver, vendorClusterId))).undefined;
        });
    });
});
