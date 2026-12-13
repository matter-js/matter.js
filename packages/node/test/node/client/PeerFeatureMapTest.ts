/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { LevelControlClient } from "#behaviors/level-control";
import { OnOffClient } from "#behaviors/on-off";
import { BehaviorInitializationError } from "#endpoint/errors.js";
import { ClientStructure } from "#node/client/ClientStructure.js";
import { ClientStructureEvents } from "#node/client/ClientStructureEvents.js";
import type { ServerNode } from "#node/ServerNode.js";
import { Environment, fromJson, toJson } from "@matter/general";
import { ClusterModel, FieldModel, Matter, MatterModel } from "@matter/model";
import { MockSite, subscribedPeer } from "@matter/node/testing";
import { Read, type ReadResult } from "@matter/protocol";
import { AttributeId, BitmapEncodedValue, ClusterId, EndpointNumber, TlvAny } from "@matter/types";
import { OnOff } from "@matter/types/clusters/on-off";

const onOffKey = "nodes.peer1.endpoints.1.6";
const descriptorKey = "nodes.peer1.endpoints.1.29";
const vendorClusterId = 0xfff1fc01;
const vendorKey = `nodes.peer1.endpoints.1.${vendorClusterId}`;
const featureMapId = "65532";
const encodedKey = "__encodedFeatureMap__";
const onOffFeatures = { lighting: true, deadFrontBehavior: false, offOnly: false };

/**
 * Commissions a device, closes the controller and returns its storage.  {@link edit} changes the stored values of the
 * peer, which are then serialized the way a file store does, so no symbol-keyed property survives.
 */
async function storedPeer(site: MockSite, edit: (storage: Record<string, any>) => void) {
    const { controller } = await site.addCommissionedPair();
    const storage = site.storageFor(controller.id);
    await MockTime.resolve(controller.close());

    edit(storage);
    for (const key in storage) {
        if (key.startsWith("nodes.peer1.")) {
            storage[key] = fromJson(toJson(storage[key]));
        }
    }

    return { id: controller.id, storage };
}

async function reboot(site: MockSite, id: string) {
    const controller = await site.addNode(undefined, { id, index: 1 });
    return { controller, endpoint: endpointOf(controller) };
}

/**
 * The standard model with a OnOff feature at bit 20 the standard model does not name.
 */
function modelWithVendorOnOffFeature() {
    const model = new MatterModel({}, ...Matter.children.map(child => child.clone()));
    const onOff = model.get(ClusterModel, "OnOff");
    expect(onOff).not.undefined;
    onOff!.featureMap.children.push(new FieldModel({ name: "VF", title: "VendorFeature", constraint: "20" }));
    return model;
}

function endpointOf(controller: ServerNode) {
    return controller.peers.get("peer1")!.endpoints.for(EndpointNumber(1));
}

/**
 * Values as a version without the encoded FeatureMap and the definition fingerprint stored them.
 */
function asStoredBefore(values: Record<string, unknown>) {
    const { [encodedKey]: _encoded, __definition__: _definition, ...rest } = values;
    return rest;
}

/**
 * Stores a cluster outside the model on the peer's endpoint 1 and lists it in the descriptor.
 */
function addVendorCluster(storage: Record<string, any>, encoded?: number) {
    storage[vendorKey] = {
        [featureMapId]: {},
        "65533": 1,
        "65531": [65531, 65532, 65533],
        __version__: 1,
        ...(encoded === undefined ? {} : { [encodedKey]: encoded }),
    };
    const descriptor = storage[descriptorKey];
    storage[descriptorKey] = { ...descriptor, "1": [...descriptor["1"], vendorClusterId] };
}

function vendorClusterOf(controller: ServerNode) {
    const endpoint = endpointOf(controller);
    const type = Object.values(endpoint.behaviors.supported).find(type => type.schema?.id === vendorClusterId);
    expect(type).not.undefined;
    const state: Record<string, unknown> = endpoint.stateOf(type!);
    return { featureMap: state.featureMap, encoded: endpoint.behaviors.encodedFeatureMapOf(type!) };
}

/**
 * Reports a FeatureMap for the OnOff cluster of the peer's endpoint 1.
 */
async function reportOnOffFeatureMap(controller: ServerNode, encoded: number) {
    const value = { ...onOffFeatures };
    Object.defineProperty(value, BitmapEncodedValue, { value: encoded });
    const path = { endpointId: EndpointNumber(1), clusterId: ClusterId(OnOff.id), attributeId: AttributeId(0xfffc) };
    const report: ReadResult.AttributeValue = { kind: "attr-value", path, value, version: 1, tlv: TlvAny };
    async function* chunks() {
        yield (async function* () {
            yield report;
        })();
    }

    const structure = controller.peers.get("peer1")!.env.get(ClientStructure);
    const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });
    await MockTime.resolve(
        (async () => {
            for await (const chunk of structure.mutate(request, chunks())) {
                for await (const _report of chunk);
            }
        })(),
    );
}

describe("Peer encoded FeatureMap", () => {
    before(() => {
        MockTime.init();
    });

    describe("reported by a peer", () => {
        async function controllerWith(site: MockSite, matter: MatterModel) {
            const { controller } = await site.addCommissionedPair({
                // MockSite types controller config as Configuration<any>, which rejects behavior-state keys
                controller: { controller: { matter } } as any,
            });
            return controller;
        }

        it("returns a bit the model does not name", async () => {
            await using site = new MockSite();
            const matter = new MatterModel({}, ...Matter.children.map(child => child.clone()));
            const { children } = matter.get(ClusterModel, "OnOff")!.featureMap;
            children.splice(
                children.findIndex(feature => feature.name === "LT"),
                1,
            );
            const endpoint = endpointOf(await controllerWith(site, matter));

            expect(endpoint.globalsOf(OnOffClient).featureMap).deep.equal({ deadFrontBehavior: false, offOnly: false });
            expect(endpoint.behaviors.encodedFeatureMapOf(OnOffClient)).equal(1);
            expect(endpoint.behaviors.encodedFeatureMapOf("onOff")).equal(1);
        });

        it("returns every bit of a cluster outside the model", async () => {
            await using site = new MockSite();
            const children = Matter.children.filter(child => child.name !== "OnOff").map(child => child.clone());
            const endpoint = endpointOf(await controllerWith(site, new MatterModel({}, ...children)));
            const type = Object.values(endpoint.behaviors.supported).find(type => type.schema?.id === OnOff.id)!;

            expect(Reflect.get(endpoint.stateOf(type), "featureMap")).deep.equal({});
            expect(endpoint.behaviors.encodedFeatureMapOf(type)).equal(1);
        });

        it("updates a bit the model does not name without an event or a new cluster type", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const endpoint = endpointOf(controller);
            const announced = new Array<string>();
            Reflect.get(endpoint.eventsOf(OnOffClient), "featureMap$Changed").on(() => {
                announced.push("featureMap$Changed");
            });
            controller.peers
                .get("peer1")!
                .env.get(ClientStructureEvents)
                .clusterReplaced.on(() => {
                    announced.push("clusterReplaced");
                });

            await reportOnOffFeatureMap(controller, 1 | (1 << 20));

            expect(endpoint.behaviors.encodedFeatureMapOf(OnOffClient)).equal(1 | (1 << 20));
            expect(announced).deep.equal([]);
        });

        it("returns nothing for a local behavior or an unknown ID", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();

            expect(device.parts.get("part0")!.behaviors.encodedFeatureMapOf("onOff")).undefined;
            expect(endpointOf(controller).behaviors.encodedFeatureMapOf("levelControl")).undefined;
            expect(() => endpointOf(controller).behaviors.encodedFeatureMapOf(LevelControlClient)).throws(
                BehaviorInitializationError,
            );
        });
    });

    describe("cluster in the model", () => {
        it("restores a stored encoded FeatureMap, including a bit the model does not name", async () => {
            await using site = new MockSite();
            const encoded = 1 | (1 << 20);
            const { id } = await storedPeer(site, storage => {
                storage[onOffKey] = { ...storage[onOffKey], [encodedKey]: encoded };
            });

            const { endpoint } = await reboot(site, id);
            const featureMap = endpoint.globalsOf(OnOffClient).featureMap;

            expect(featureMap).deep.equal(onOffFeatures);
            expect(endpoint.behaviors.encodedFeatureMapOf(OnOffClient)).equal(encoded);
        });

        it("keeps the stored FeatureMap when the definition is unchanged", async () => {
            // A version without the encoded FeatureMap updates only the attribute value
            await using site = new MockSite();
            const { id } = await storedPeer(site, storage => {
                storage[onOffKey] = { ...storage[onOffKey], [encodedKey]: 0 };
            });

            const { endpoint } = await reboot(site, id);

            expect(endpoint.globalsOf(OnOffClient).featureMap).deep.equal(onOffFeatures);
        });

        it("enables a feature the node's own model names from the stored encoded FeatureMap", async () => {
            await using site = new MockSite();
            const { id } = await storedPeer(site, storage => {
                storage[onOffKey] = { ...storage[onOffKey], [encodedKey]: 1 | (1 << 20) };
            });

            const environment = new Environment(id);
            environment.set(MatterModel, modelWithVendorOnOffFeature());
            const controller = await site.addNode(undefined, { id, index: 1, environment });
            const endpoint = endpointOf(controller);
            const schema = endpoint.behaviors.supported.onOff.schema;
            if (!(schema instanceof ClusterModel)) {
                expect.fail("OnOff has no cluster schema");
            }

            expect(schema.supportedFeatures.has("VF")).true;
            expect(schema.supportedFeatures.has("LT")).true;
            expect(endpoint.globalsOf(OnOffClient).featureMap).deep.equal({ ...onOffFeatures, vendorFeature: true });
        });

        it("restores the named features of a FeatureMap stored without its encoded value", async () => {
            await using site = new MockSite();
            const { id } = await storedPeer(site, storage => {
                storage[onOffKey] = asStoredBefore(storage[onOffKey]);
            });

            const { endpoint } = await reboot(site, id);
            const featureMap = endpoint.globalsOf(OnOffClient).featureMap;

            expect(featureMap).deep.equal(onOffFeatures);
            expect(endpoint.behaviors.encodedFeatureMapOf(OnOffClient)).undefined;
        });

        it("stores the encoded FeatureMap that storage lacked when the peer reports the FeatureMap", async () => {
            await using site = new MockSite();
            const { id, storage } = await storedPeer(site, storage => {
                storage[onOffKey] = asStoredBefore(storage[onOffKey]);
            });

            const { controller, endpoint } = await reboot(site, id);

            await MockTime.resolve(
                (async () => {
                    const read = controller.peers.get("peer1")!.interaction.read(
                        Read(
                            Read.Attribute({
                                endpoint: EndpointNumber(1),
                                cluster: OnOff,
                                attributes: ["featureMap"],
                            }),
                        ),
                    );
                    for await (const _chunk of read);
                })(),
            );

            expect(endpoint.behaviors.encodedFeatureMapOf(OnOffClient)).equal(1);
            expect(storage[onOffKey][encodedKey]).equal(1);
        });

        it("reads a cluster stored without its encoded FeatureMap again when the peer subscribes", async () => {
            await using site = new MockSite();
            const { id, storage } = await storedPeer(site, storage => {
                storage[onOffKey] = asStoredBefore(storage[onOffKey]);
            });

            const { controller, endpoint } = await reboot(site, id);
            const replaced = new Array<string>();
            controller.peers
                .get("peer1")!
                .env.get(ClientStructureEvents)
                .clusterReplaced.on((_endpoint, type) => {
                    replaced.push(type.id);
                });
            await subscribedPeer(controller, "peer1");

            expect(endpoint.behaviors.encodedFeatureMapOf(OnOffClient)).equal(1);
            expect(storage[onOffKey][encodedKey]).equal(1);

            // The FeatureMap names the same features, so no cluster changes its type
            expect(replaced).deep.equal([]);
        });

        it("replaces a cluster whose reported FeatureMap changes a named feature", async () => {
            await using site = new MockSite();
            const { id } = await storedPeer(site, storage => {
                storage[onOffKey] = {
                    ...asStoredBefore(storage[onOffKey]),
                    [featureMapId]: { ...onOffFeatures, lighting: false },
                };
            });

            const { controller, endpoint } = await reboot(site, id);
            const replaced = new Array<string>();
            controller.peers
                .get("peer1")!
                .env.get(ClientStructureEvents)
                .clusterReplaced.on((_endpoint, type) => {
                    replaced.push(type.id);
                });
            await subscribedPeer(controller, "peer1");

            expect(endpoint.globalsOf(OnOffClient).featureMap).deep.equal(onOffFeatures);
            expect(replaced).deep.equal(["onOff"]);
        });
    });

    describe("cluster outside the model", () => {
        it("restores a stored encoded FeatureMap", async () => {
            await using site = new MockSite();
            const { id } = await storedPeer(site, storage => addVendorCluster(storage, 0b1011));

            const { controller } = await reboot(site, id);
            const { featureMap, encoded } = vendorClusterOf(controller);

            expect(featureMap).deep.equal({});
            expect(encoded).equal(0b1011);
        });

        it("leaves the encoded FeatureMap undefined when storage lacks it", async () => {
            await using site = new MockSite();
            const { id } = await storedPeer(site, storage => addVendorCluster(storage));

            const { controller } = await reboot(site, id);
            const { featureMap, encoded } = vendorClusterOf(controller);

            expect(featureMap).deep.equal({});
            expect(encoded).undefined;
        });
    });
});
