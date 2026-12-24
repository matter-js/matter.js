/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Behavior } from "#behavior/Behavior.js";
import { AdministratorCommissioningServer } from "#behaviors/administrator-commissioning";
import { BindingServer } from "#behaviors/binding";
import { BooleanStateBehavior, BooleanStateServer } from "#behaviors/boolean-state";
import { BridgedDeviceBasicInformationServer } from "#behaviors/bridged-device-basic-information";
import { DescriptorServer } from "#behaviors/descriptor";
import { GroupKeyManagementBehavior } from "#behaviors/group-key-management";
import { GroupsServer } from "#behaviors/groups";
import { IdentifyClient, IdentifyServer } from "#behaviors/identify";
import { OnOffClient, OnOffServer } from "#behaviors/on-off";
import { CameraControllerDevice } from "#devices/camera-controller";
import { DoorLockDevice } from "#devices/door-lock";
import { OnOffLightDevice, OnOffLightRequirements } from "#devices/on-off-light";
import { OnOffLightSwitchDevice, OnOffLightSwitchRequirements } from "#devices/on-off-light-switch";
import { RainSensorDevice } from "#devices/rain-sensor";
import type { Endpoint } from "#endpoint/Endpoint.js";
import { SupportedBehaviors } from "#endpoint/properties/SupportedBehaviors.js";
import { SupportedClientClusters } from "#endpoint/properties/SupportedClientClusters.js";
import { MutableEndpoint } from "#endpoint/type/MutableEndpoint.js";
import { AggregatorEndpoint } from "#endpoints/aggregator";
import { BridgedNodeEndpoint } from "#endpoints/bridged-node";
import { PowerSourceEndpoint } from "#endpoints/power-source";
import { DeviceTypeConformanceError, DeviceTypeViolationError } from "#node/server/DeviceTypeConformanceError.js";
import { DeviceTypeConformanceService } from "#node/server/DeviceTypeConformanceService.js";
import { Environment, ImplementationError, MatterAggregateError } from "@matter/general";
import {
    AttributeModel,
    ClusterModel,
    CommandModel,
    ConditionModel,
    DeviceClassification,
    DeviceTypeConformance,
    DeviceTypeModel,
    type DeviceTypeViolation,
    FeatureMap,
    FieldModel,
    Matter,
    MatterModel,
    RequirementModel,
    RequirementResolver,
} from "@matter/model";
import { MockServerNode } from "@matter/node/testing";
import { DoorLock } from "@matter/types/clusters/door-lock";
import {
    createBleNode,
    createNode,
    createUnjudgedNode,
    deviceTypeList,
    featuresOf,
    RootWithWiFi,
    serverPass,
    violationsOf,
} from "./validation-helpers.js";

const { Identify, Groups, OnOff, ScenesManagement } = OnOffLightRequirements.server.mandatory;

function lightWith(...behaviors: SupportedBehaviors.List) {
    return MutableEndpoint({
        name: "OnOffLight",
        deviceType: OnOffLightDevice.deviceType,
        deviceRevision: OnOffLightDevice.deviceRevision,
        behaviors: SupportedBehaviors(...behaviors),
    });
}

// Lacks the mandatory Identify server, whose own nested TriggerEffect requirement must not repeat the finding
const lightWithoutIdentify = lightWith(Groups, OnOff, ScenesManagement);

const ASSERTER_ID = 0xfff1_0020;

// Lacks the mandatory ScenesManagement server, whose nested CopyScene requirement must not repeat the finding
const lightWithoutScenes = lightWith(Identify, Groups, OnOff);

// OnOff lacks the Lighting feature, which OnOffLight names by its title LIGHTING
const lightWithoutLighting = lightWith(Identify, Groups, OnOffServer, ScenesManagement);

const lightWithoutTriggerEffect = lightWith(IdentifyServer, Groups, OnOff, ScenesManagement);

// Carries the Groups server that DoorLock disallows
const lockWithGroups = DoorLockDevice.with(GroupsServer);

const lockState = {
    lockState: DoorLock.LockState.Locked,
    lockType: DoorLock.LockType.DeadBolt,
    actuatorEnabled: true,
    operatingMode: DoorLock.OperatingMode.Normal,
};

function switchWith(servers: SupportedBehaviors.List, clients: SupportedClientClusters.List) {
    return MutableEndpoint({
        name: "OnOffLightSwitch",
        deviceType: OnOffLightSwitchDevice.deviceType,
        deviceRevision: OnOffLightSwitchDevice.deviceRevision,
        behaviors: SupportedBehaviors(OnOffLightSwitchRequirements.server.mandatory.Identify, ...servers),
        clientClusters: SupportedClientClusters(...clients),
    });
}

// Carries the mandatory Identify and OnOff clients and the Binding server Base requires of a simple client
const completeSwitch = switchWith([BindingServer], [IdentifyClient, OnOffClient]);

const switchWithoutOnOffClient = switchWith([BindingServer], [IdentifyClient]);

const switchWithoutIdentify = MutableEndpoint({
    name: "OnOffLightSwitch",
    deviceType: OnOffLightSwitchDevice.deviceType,
    deviceRevision: OnOffLightSwitchDevice.deviceRevision,
    behaviors: SupportedBehaviors(BindingServer),
    clientClusters: SupportedClientClusters(OnOffClient),
});

// Lacks the Binding server that Base requires of a simple device type with an application client
const switchWithoutBinding = switchWith([], [IdentifyClient, OnOffClient]);

// A simple device type the model does not define, with an application client
const customSimpleWithOnOffClient = MutableEndpoint({
    name: "CustomSwitch",
    deviceType: 0xfff1_0040,
    deviceRevision: 1,
    deviceClass: DeviceClassification.Simple,
    behaviors: SupportedBehaviors(),
    clientClusters: SupportedClientClusters(OnOffClient),
});

// Stand-in base for a device type that cannot start without implementations; only its Descriptor names the device type
const DescribedLight = OnOffLightDevice.with(DescriptorServer);

// BooleanState lacks the ChangeEvent feature, whose requirement depends on the revision; the StateChange emitter its
// base had remains, but the event lacks operational support
const rainSensorWithoutChangeEvent = RainSensorDevice.with(BooleanStateServer.with());

// BooleanState derived without the ChangeEvent feature from a base that never had it, so no StateChange emitter exists
const rainSensorWithoutStateChange = RainSensorDevice.with(BooleanStateBehavior.with());

// Carries GroupKeyManagement, a singleton of RootNode. Stand-in: the unimplemented behavior, because the server
// cannot initialize off the root
const lightWithGroupKeyManagement = OnOffLightDevice.with(GroupKeyManagementBehavior);

// Carries OnOff, which RainSensor does not list and OnOffLight lists without the singleton quality
const rainSensorWithOnOff = RainSensorDevice.with(OnOffServer);

// Carries AdministratorCommissioning, a singleton of RootNode
const bridgedNodeWithAdministratorCommissioning = BridgedNodeEndpoint.with(AdministratorCommissioningServer);

/**
 * A model whose RootNode declares GroupKeyManagement a singleton and whose OnOffLight lists nothing. With
 * {@link bridgedNodeIsNode} BridgedNode is classified `node` and declares Identify a singleton.
 */
function singletonModel({ rootIsNode = true, bridgedNodeIsNode = false } = {}) {
    const model = new MatterModel(
        {},
        new DeviceTypeModel({ name: "Base", classification: "base" }),
        new DeviceTypeModel(
            { name: "RootNode", id: 0x16, classification: rootIsNode ? "node" : "simple" },
            new RequirementModel({
                name: "GroupKeyManagement",
                id: 0x3f,
                element: "serverCluster",
                quality: "I",
            }),
        ),
        new DeviceTypeModel(
            { name: "BridgedNode", id: 0x13, classification: bridgedNodeIsNode ? "node" : "utility" },
            new RequirementModel({ name: "Identify", id: 3, element: "serverCluster", quality: "I" }),
        ),
        new DeviceTypeModel({ name: "OnOffLight", id: OnOffLightDevice.deviceType, classification: "simple" }),
        new ClusterModel({ name: "Identify", id: 3 }),
        new ClusterModel({ name: "GroupKeyManagement", id: 0x3f }),
    );
    model.finalize();
    return model;
}

function singletonViolationsOf(endpoint: Endpoint, model?: MatterModel) {
    return violationsOf(endpoint, model)
        .filter(v => v.kind === "singletonMisplaced")
        .map(v => [v.deviceType, v.requirement]);
}

/**
 * A model whose OnOffLight requires OnOff with its Lighting feature under {@link conformance}, which may name the
 * OnOff feature `OFFONLY`, off on a standard light, and OnOffLight's condition `Wanted`.
 */
function lightingFeatureModel(conformance: string) {
    const featureMap = FeatureMap.clone();
    featureMap.children = [
        new FieldModel({ name: "LT", title: "Lighting", constraint: "0" }),
        new FieldModel({ name: "OFFONLY", title: "OffOnly", constraint: "2" }),
    ];

    const model = new MatterModel(
        {},
        new DeviceTypeModel({ name: "Base", classification: "base" }),
        new DeviceTypeModel(
            { name: "OnOffLight", id: OnOffLightDevice.deviceType, classification: "simple" },
            new ConditionModel({ name: "Wanted" }),
            new RequirementModel(
                { name: "OnOff", id: 6, element: "serverCluster", conformance: "M" },
                new RequirementModel({ name: "LT", element: "feature", conformance }),
            ),
        ),
        new ClusterModel({ name: "OnOff", id: 6, children: [featureMap] }),
    );
    model.finalize();
    return model;
}

/**
 * A model whose OnOffLight requires the DeadFrontBehavior feature, a Pending attribute and a Pend command of OnOff,
 * none of which a standard light carries, and whose OnOff defines each of them with {@link conformance}.
 */
function ownConformanceModel(conformance: string) {
    const featureMap = FeatureMap.clone();
    featureMap.children = [
        new FieldModel({ name: "LT", title: "Lighting", constraint: "0" }),
        new FieldModel({ name: "DF", title: "DeadFrontBehavior", constraint: "1", conformance }),
    ];

    const model = new MatterModel(
        {},
        new DeviceTypeModel({ name: "Base", classification: "base" }),
        new DeviceTypeModel(
            { name: "OnOffLight", id: OnOffLightDevice.deviceType, classification: "simple" },
            new RequirementModel(
                { name: "OnOff", id: 6, element: "serverCluster", conformance: "M" },
                new RequirementModel({ name: "DF", element: "feature", conformance: "M" }),
                new RequirementModel({ name: "Pending", element: "attribute", conformance: "M" }),
                new RequirementModel({ name: "Pend", element: "command", conformance: "M" }),
            ),
        ),
        new ClusterModel({
            name: "OnOff",
            id: 6,
            children: [
                featureMap,
                new AttributeModel({ name: "Pending", id: 0x7ff0, type: "bool", conformance }),
                new CommandModel({ name: "Pend", id: 0x7f, direction: "request", response: "status", conformance }),
            ],
        }),
    );
    model.finalize();
    return model;
}

function requirementOf(deviceType: string, ...path: string[]) {
    let model = Matter.deviceTypes(deviceType)?.get(RequirementModel, path[0]);
    for (const name of path.slice(1)) {
        model = model?.get(RequirementModel, name);
    }
    if (model === undefined) {
        throw new ImplementationError(`Test fixture names unknown requirement ${deviceType}.${path.join(".")}`);
    }
    return model;
}

describe("DeviceTypeConformance", () => {
    it("accepts a device type built from its own definition", async () => {
        const node = await createNode();
        const light = await node.add(OnOffLightDevice, { id: "light" });

        expect(violationsOf(light)).deep.equals([]);

        await node.close();
    });

    it("reports a mandatory server cluster the endpoint lacks", async () => {
        const node = await createNode();
        const endpoint = await node.add(lightWithoutIdentify, { id: "light" });

        expect(requirementOf("OnOffLight", "Identify", "TriggerEffect").isMandatory).true;

        const violations = violationsOf(endpoint);

        expect(violations.length).equals(1);
        expect(violations[0].deviceType).equals("OnOffLight");
        expect(violations[0].kind).equals("missing");
        expect(violations[0].requirement).equals("Identify");

        await node.close();
    });

    it("reports a missing cluster once, not again for its nested requirements", async () => {
        const node = await createNode();
        const endpoint = await node.add(lightWithoutScenes, { id: "light" });

        expect(requirementOf("OnOffLight", "ScenesManagement", "CopyScene").isMandatory).true;

        expect(violationsOf(endpoint).map(v => [v.kind, v.requirement])).deep.equals([["missing", "ScenesManagement"]]);

        await node.close();
    });

    it("reports a disallowed cluster the endpoint carries", async () => {
        const node = await createNode();
        const endpoint = await node.add(lockWithGroups, { id: "lock", doorLock: lockState });

        expect(String(requirementOf("DoorLock", "Groups").conformance)).equals("X");
        expect(violationsOf(endpoint).map(v => [v.kind, v.requirement])).deep.equals([["disallowed", "Groups"]]);

        await node.close();
    });

    it("accepts a disallowed cluster the endpoint does not carry", async () => {
        const node = await createNode();
        const endpoint = await node.add(DoorLockDevice, { id: "lock", doorLock: lockState });

        expect(requirementOf("DoorLock", "Groups").isDisallowed).true;

        expect(violationsOf(endpoint)).deep.equals([]);

        await node.close();
    });

    it("does not disallow an element only a false condition forbids", async () => {
        const node = await MockServerNode.createOnline();

        expect(String(requirementOf("RootNode", "AccessControl", "Extension").conformance)).equals("AclExtensionCond");
        expect(featuresOf(node, "AccessControl").has("EXTS")).true;
        expect(serverPass().nodeEndpointConditionsOf(node).has("AclExtensionCond")).false;

        expect(violationsOf(node).map(v => v.requirement)).not.includes("AccessControl.Extension");

        await node.close();
    });

    it("reports an element present that a feature term forbids", async () => {
        const node = await createNode();
        const light = await node.add(OnOffLightDevice, { id: "light" });

        expect(violationsOf(light, lightingFeatureModel("OFFONLY")).map(v => [v.kind, v.requirement])).deep.equals([
            ["disallowed", "OnOff.LT"],
        ]);

        await node.close();
    });

    it("disallows by a feature term whatever condition it is combined with", async () => {
        const node = await createNode();
        const light = await node.add(OnOffLightDevice, { id: "light" });

        const judged = (conformance: string) =>
            violationsOf(light, lightingFeatureModel(conformance)).map(v => [v.kind, v.requirement]);

        expect(judged("Wanted & OFFONLY")).deep.equals([["disallowed", "OnOff.LT"]]);
        expect(judged("Wanted | OFFONLY")).deep.equals([]);

        await node.close();
    });

    it("reports a mandatory feature by the feature's code", async () => {
        const node = await createNode();
        const endpoint = await node.add(lightWithoutLighting, { id: "light" });

        const requirement = requirementOf("OnOffLight", "OnOff", "LT");
        expect(RequirementResolver.featureOf(requirement)?.name).equals("LT");

        expect(violationsOf(endpoint).map(v => [v.kind, v.requirement])).deep.equals([["missing", "OnOff.LT"]]);

        await node.close();
    });

    it("reports a mandatory command the cluster does not implement", async () => {
        const node = await createNode();
        const endpoint = await node.add(lightWithoutTriggerEffect, { id: "light" });

        expect(violationsOf(endpoint).map(v => [v.kind, v.requirement])).deep.equals([
            ["missing", "Identify.TriggerEffect"],
        ]);

        await node.close();
    });

    it("does not report a mandatory element its own definition marks provisional as missing", async () => {
        const node = await createNode();
        const light = await node.add(OnOffLightDevice, { id: "light" });

        expect(violationsOf(light, ownConformanceModel("P, O"))).deep.equals([]);

        await node.close();
    });

    it("reports a mandatory element its own definition marks optional but not provisional as missing", async () => {
        const node = await createNode();
        const light = await node.add(OnOffLightDevice, { id: "light" });

        expect(violationsOf(light, ownConformanceModel("O")).map(v => [v.kind, v.requirement])).deep.equals([
            ["missing", "OnOff.DF"],
            ["missing", "OnOff.Pending"],
            ["missing", "OnOff.Pend"],
        ]);

        await node.close();
    });

    it("does not report a requirement whose conformance it cannot decide", async () => {
        const node = await createNode();
        const endpoint = await node.add(rainSensorWithoutChangeEvent, { id: "rain" });

        expect(String(requirementOf("RainSensor", "BooleanState", "CHGEVENT").conformance)).equals("Rev >= v2");
        expect(featuresOf(endpoint, "BooleanState").has("CHGEVENT")).false;

        expect(violationsOf(endpoint).map(v => v.requirement)).not.includes("BooleanState.CHGEVENT");

        await node.close();
    });

    it("accepts a mandatory event the cluster emits", async () => {
        const node = await createNode();
        const endpoint = await node.add(RainSensorDevice, { id: "rain" });

        expect(violationsOf(endpoint)).deep.equals([]);

        await node.close();
    });

    it("reports a mandatory event whose emitter survives from a base with the feature on", async () => {
        const node = await createNode();
        const endpoint = await node.add(rainSensorWithoutChangeEvent, { id: "rain" });

        expect(violationsOf(endpoint).map(v => [v.kind, v.requirement])).deep.equals([
            ["missing", "BooleanState.StateChange"],
        ]);

        await node.close();
    });

    it("reports a mandatory event the cluster has no emitter for", async () => {
        const node = await createNode();
        const endpoint = await node.add(rainSensorWithoutStateChange, { id: "rain" });

        expect(violationsOf(endpoint).map(v => [v.kind, v.requirement])).deep.equals([
            ["missing", "BooleanState.StateChange"],
        ]);

        await node.close();
    });

    it("accepts mandatory client clusters in the client list", async () => {
        const node = await createNode();
        const endpoint = await node.add(completeSwitch, { id: "switch" });

        expect(violationsOf(endpoint)).deep.equals([]);

        await node.close();
    });

    it("reports a mandatory client cluster missing from the client list", async () => {
        const node = await createNode();
        const endpoint = await node.add(switchWithoutOnOffClient, { id: "switch" });

        expect(violationsOf(endpoint).map(v => [v.kind, v.requirement])).deep.equals([["missing", "client:OnOff"]]);

        await node.close();
    });

    it("reports a cluster missing on both sides once per side", async () => {
        const node = await createNode();
        const endpoint = await node.add(switchWithoutIdentify, { id: "switch" });

        expect(violationsOf(endpoint).map(v => [v.kind, v.requirement])).deep.equals([
            ["missing", "Identify"],
            ["missing", "client:Identify"],
        ]);

        await node.close();
    });

    it("skips a device type the model does not know", async () => {
        const node = await createNode();

        // Stand-in: a light lacking Identify whose Descriptor lists only a manufacturer-specific device type
        const endpoint = await node.add(lightWithoutIdentify.with(DescriptorServer), {
            id: "custom",
            descriptor: { deviceTypeList: deviceTypeList(0xfff1_0000) },
        });

        expect(violationsOf(endpoint)).deep.equals([]);

        await node.close();
    });

    it("does not report a component's requirements against the composing endpoint", async () => {
        const node = await createNode();

        // Stand-in: a light whose Descriptor lists BatteryStorage, which requires its ElectricalSensor component to
        // carry ElectricalPowerMeasurement
        const endpoint = await node.add(DescribedLight, {
            id: "battery",
            descriptor: { deviceTypeList: deviceTypeList("BatteryStorage") },
        });

        expect(requirementOf("BatteryStorage", "ElectricalSensor", "ElectricalPowerMeasurement").isMandatory).true;

        // The missing components are reported by count; their nested requirements are not
        expect(violationsOf(endpoint).filter(({ kind }) => kind !== "instanceCount")).deep.equals([]);

        await node.close();
    });

    it("reports a stated condition the scope does not name, with the declared spelling", async () => {
        const node = await createNode();
        const endpoint = await node.add(OnOffLightDevice, { id: "light", deviceConditions: ["duplicate"] });

        expect(violationsOf(endpoint).map(v => [v.kind, v.requirement, v.detail])).deep.equals([
            ["unknownCondition", "duplicate", 'Unknown condition "duplicate"; did you mean "Duplicate"?'],
        ]);

        await node.close();
    });

    describe("Base requirements", () => {
        it("requires Binding of a simple device type with an application client", async () => {
            // The node's model does not define the switch's device type, so the node adds no Binding server
            const node = await createUnjudgedNode();
            const endpoint = await node.add(switchWithoutBinding, { id: "switch" });

            expect(violationsOf(endpoint).map(v => [v.deviceType, v.kind, v.requirement])).deep.equals([
                ["Base", "missing", "Binding"],
            ]);

            await node.close();
        });

        describe("a missing Binding server", () => {
            it("is added to an endpoint of a simple device type with a mandatory application client", async () => {
                const node = await createNode();
                const endpoint = await node.add(switchWithoutBinding, { id: "switch" });

                expect(endpoint.behaviors.supported.binding).equals(BindingServer);
                expect(violationsOf(endpoint)).deep.equals([]);

                await node.close();
            });

            it("is not added over a behavior with the Binding server's id", async () => {
                class NotBinding extends Behavior {
                    static override readonly id = "binding";
                }
                const node = await createNode();
                const endpoint = await node.add(switchWith([NotBinding], [IdentifyClient, OnOffClient]), {
                    id: "switch",
                });

                expect(endpoint.behaviors.supported.binding).equals(NotBinding);
                expect(violationsOf(endpoint).map(v => [v.deviceType, v.kind, v.requirement])).deep.equals([
                    ["Base", "missing", "Binding"],
                ]);

                await node.close();
            });

            it("is added for an application client the developer adds", async () => {
                const node = await createNode();
                const endpoint = await node.add(OnOffLightDevice.withClientClusters(OnOffClient), { id: "light" });

                expect(endpoint.behaviors.supported.binding).equals(BindingServer);
                expect(violationsOf(endpoint)).deep.equals([]);

                await node.close();
            });

            it("is not added to an endpoint without an application client", async () => {
                // Characterization: passes without the Binding injection too
                const node = await createNode();
                const endpoint = await node.add(OnOffLightDevice.withClientClusters(IdentifyClient), { id: "light" });

                expect(endpoint.behaviors.supported.binding).undefined;

                await node.close();
            });

            it("is neither added nor required where every application client is one a binding never directs", async () => {
                const node = await createNode();
                const endpoint = await node.add(CameraControllerDevice, { id: "controller" });

                expect(endpoint.behaviors.supported.binding).undefined;
                expect(violationsOf(endpoint).filter(({ requirement }) => requirement === "Binding")).deep.equals([]);

                await node.close();
            });

            it("is not added to a utility endpoint with an application client", async () => {
                // Characterization: passes without the Binding injection too
                const node = await createNode();
                const endpoint = await node.add(PowerSourceEndpoint.withClientClusters(OnOffClient), { id: "power" });

                expect(endpoint.behaviors.supported.binding).undefined;
                expect(violationsOf(endpoint).filter(({ requirement }) => requirement === "Binding")).deep.equals([]);

                await node.close();
            });

            it("is not added to a node endpoint with an application client", async () => {
                // Characterization: passes without the Binding injection too
                const node = await MockServerNode.createOnline(
                    MockServerNode.RootEndpoint.withClientClusters(OnOffClient),
                    { device: undefined },
                );

                expect(node.behaviors.supported.binding).undefined;

                await node.close();
            });

            it("keeps the Binding server the developer declares", async () => {
                // Characterization: passes without the Binding injection too
                class CustomBindingServer extends BindingServer {}
                const node = await createNode();
                const endpoint = await node.add(switchWith([CustomBindingServer], [IdentifyClient, OnOffClient]), {
                    id: "switch",
                });

                expect(endpoint.behaviors.supported.binding).equals(CustomBindingServer);

                await node.close();
            });

            it("is not added to an endpoint of a device type the model does not define, which is not judged", async () => {
                // Characterization: passes without the Binding injection too
                const node = await createNode();
                const endpoint = await node.add(customSimpleWithOnOffClient, { id: "custom" });

                expect(endpoint.behaviors.supported.binding).undefined;
                expect(violationsOf(endpoint)).deep.equals([]);

                await node.close();
            });

            it("is added where the DeviceTypeList states a simple device type the endpoint type does not", async () => {
                const node = await createNode();
                const endpoint = await node.add(customSimpleWithOnOffClient.with(DescriptorServer), {
                    id: "custom",
                    descriptor: { deviceTypeList: deviceTypeList("OnOffLightSwitch") },
                });

                expect(endpoint.behaviors.supported.binding).equals(BindingServer);
                expect(violationsOf(endpoint).filter(({ requirement }) => requirement === "Binding")).deep.equals([]);

                await node.close();
            });

            it("is added with validation off", async () => {
                const environment = new Environment("test");
                environment.vars.set("endpoint.validation", "off");
                const node = await MockServerNode.createOnline(undefined, { environment, device: undefined });
                expect(node.env.get(DeviceTypeConformanceService).mode).equals("off");
                const endpoint = await node.add(switchWithoutBinding, { id: "switch" });

                expect(endpoint.behaviors.supported.binding).equals(BindingServer);

                await node.close();
            });
        });

        it("counts an extended application server for the Server condition", async () => {
            const model = new MatterModel(
                {},
                new DeviceTypeModel(
                    { name: "Base", classification: "base" },
                    new ConditionModel({ name: "Server" }),
                    new RequirementModel({
                        name: "Marker",
                        id: 0x7ff3,
                        element: "serverCluster",
                        conformance: "Server",
                    }),
                ),
                new DeviceTypeModel({ name: "OnOffLight", id: OnOffLightDevice.deviceType, classification: "simple" }),
                new ClusterModel({ name: "Marker", id: 0x7ff3 }),
            );
            model.finalize();
            const ExtendedOnOffServer = OnOffServer.with("Lighting").enable({ attributes: { onTime: true } });
            expect(ExtendedOnOffServer.schema.classification).undefined;
            const node = await createUnjudgedNode();
            const endpoint = await node.add(lightWith(ExtendedOnOffServer), { id: "light" });

            expect(violationsOf(endpoint, model).map(v => [v.deviceType, v.kind, v.requirement])).deep.equals([
                ["Base", "missing", "Marker"],
            ]);

            await node.close();
        });

        it("does not report Binding on an endpoint Base does not require it of", async () => {
            const node = await createNode();
            const endpoint = await node.add(OnOffLightDevice.with(BindingServer), { id: "light" });

            expect(violationsOf(endpoint)).deep.equals([]);

            await node.close();
        });

        it("requires TagList of endpoints that duplicate a sibling's device type", async () => {
            const node = await createNode();
            const first = await node.add(OnOffLightDevice, { id: "first" });
            const second = await node.add(OnOffLightDevice, { id: "second" });

            for (const endpoint of [first, second]) {
                expect(violationsOf(endpoint).map(v => [v.deviceType, v.kind, v.requirement])).deep.equals([
                    ["Base", "missing", "Descriptor.TAGLIST"],
                ]);
            }

            await node.close();
        });

        it("requires no TagList of an aggregator's bridged devices, which disambiguate by NodeLabel", async () => {
            const node = await createNode();
            const aggregator = await node.add(AggregatorEndpoint, { id: "aggregator" });
            const bridged = new Array<Endpoint>();
            for (const id of ["first", "second"]) {
                bridged.push(
                    await aggregator.add(OnOffLightDevice.with(BridgedDeviceBasicInformationServer), {
                        id,
                        bridgedDeviceBasicInformation: { nodeLabel: id },
                    }),
                );
            }
            const plain = [
                await aggregator.add(OnOffLightDevice, { id: "third" }),
                await aggregator.add(OnOffLightDevice, { id: "fourth" }),
            ];
            const parent = await node.add(DescribedLight, { id: "parent" });
            const composed = [
                await parent.add(OnOffLightDevice, { id: "first" }),
                await parent.add(OnOffLightDevice, { id: "second" }),
            ];

            const tagList = (endpoint: Endpoint) =>
                violationsOf(endpoint)
                    .filter(v => v.requirement === "Descriptor.TAGLIST")
                    .map(v => v.deviceType);
            for (const endpoint of bridged) {
                expect(serverPass().isDuplicate(endpoint)).true;
                expect(tagList(endpoint)).deep.equals([]);
            }
            for (const endpoint of [...plain, ...composed]) {
                expect(tagList(endpoint)).deep.equals(["Base"]);
            }

            await node.close();
        });

        it("requires neither Binding nor TagList of the node endpoint", async () => {
            const node = await createNode();
            await node.add(completeSwitch, { id: "switch" });

            expect(violationsOf(node).map(v => v.requirement))
                .not.includes("Binding")
                .and.not.includes("Descriptor.TAGLIST");

            await node.close();
        });

        it("reports a requirement Base and a device type both state once, as the device type's", async () => {
            const node = await createNode();

            // Stand-ins: two siblings whose Descriptors list ClosurePanel, which requires TagList itself
            const endpoints = new Array<Endpoint>();
            for (const id of ["panel1", "panel2"]) {
                endpoints.push(
                    await node.add(DescribedLight, {
                        id,
                        descriptor: { deviceTypeList: deviceTypeList("ClosurePanel") },
                    }),
                );
            }

            expect(requirementOf("ClosurePanel", "Descriptor", "TAGLIST").isMandatory).true;

            const tagList = violationsOf(endpoints[0]).filter(v => v.requirement === "Descriptor.TAGLIST");
            expect(tagList.map(v => [v.deviceType, v.kind])).deep.equals([["ClosurePanel", "missing"]]);

            await node.close();
        });
    });

    describe("node conditions", () => {
        it("does not require NetworkCommissioning of a node that does not commission over BLE", async () => {
            const node = await createNode();

            expect(violationsOf(node).map(v => [v.kind, v.requirement])).deep.equals([]);

            await node.close();
        });

        it("requires NetworkCommissioning of a node that commissions over BLE", async () => {
            const node = await createBleNode();

            expect(violationsOf(node).map(v => [v.kind, v.deviceType, v.requirement])).deep.equals([
                ["missing", "RootNode", "NetworkCommissioning"],
            ]);

            await node.close();
        });

        it("accepts a node that commissions over BLE with NetworkCommissioning", async () => {
            const node = await createBleNode({ type: RootWithWiFi });

            expect(violationsOf(node).map(v => [v.kind, v.requirement])).deep.equals([]);

            await node.close();
        });

        // Characterization: RootNode states the diagnostics cluster of each interface as optional under its
        // condition ("[WiFi]"), so a node supporting WiFi is not required to carry it
        it("does not require the diagnostics cluster of a supported network interface", async () => {
            const node = await MockServerNode.createOnline(RootWithWiFi, { device: undefined });

            expect(violationsOf(node).map(v => [v.kind, v.requirement])).deep.equals([]);

            await node.close();
        });
    });

    describe("singleton placement", () => {
        it("accepts the singletons on the endpoint that declares them", async () => {
            const node = await MockServerNode.createOnline();

            expect(singletonViolationsOf(node)).deep.equals([]);

            await node.close();
        });

        it("reports a singleton on another endpoint of the node scope", async () => {
            const node = await createUnjudgedNode();
            const light = await node.add(lightWithGroupKeyManagement, { id: "light" });

            expect(requirementOf("RootNode", "GroupKeyManagement").quality.singleton).true;

            const violations = violationsOf(light).filter(v => v.kind === "singletonMisplaced");
            expect(violations.length).equals(1);
            expect(violations[0].deviceType).equals("RootNode");
            expect(violations[0].requirement).equals("GroupKeyManagement");

            await node.close();
        });

        it("accepts a RootNode singleton on a bridged node whose device type lists it", async () => {
            const node = await createUnjudgedNode();
            const aggregator = await node.add(AggregatorEndpoint, { id: "aggregator" });
            const bridged = await aggregator.add(bridgedNodeWithAdministratorCommissioning, { id: "bridged" });

            expect(requirementOf("RootNode", "AdministratorCommissioning").quality.singleton).true;

            expect(singletonViolationsOf(bridged)).deep.equals([]);

            await node.close();
        });

        it("accepts a cluster that another device type lists as no singleton", async () => {
            const node = await createNode();
            await node.add(OnOffLightDevice, { id: "light" });
            const sensor = await node.add(rainSensorWithOnOff, { id: "sensor" });

            expect(requirementOf("OnOffLight", "OnOff").quality.singleton).not.true;

            expect(singletonViolationsOf(sensor)).deep.equals([]);

            await node.close();
        });

        it("judges no singleton outside a node scope", async () => {
            const node = await createUnjudgedNode();
            const light = await node.add(lightWithGroupKeyManagement, { id: "light" });

            // Stand-in model: the same tree has a node scope only while RootNode is classified node
            expect(singletonViolationsOf(light, singletonModel())).deep.equals([["RootNode", "GroupKeyManagement"]]);
            expect(singletonViolationsOf(light, singletonModel({ rootIsNode: false }))).deep.equals([]);

            await node.close();
        });

        it("keeps a nested node scope's singletons to itself", async () => {
            const node = await createUnjudgedNode();
            const aggregator = await node.add(AggregatorEndpoint, { id: "aggregator" });
            const bridged = await aggregator.add(BridgedNodeEndpoint.with(GroupKeyManagementBehavior), {
                id: "bridged",
            });
            const light = await node.add(OnOffLightDevice, { id: "light" });

            // Stand-in model: BridgedNode is a node declaring Identify a singleton, so neither scope sees the other's
            // declarations
            const model = singletonModel({ bridgedNodeIsNode: true });
            expect(singletonViolationsOf(bridged, model)).deep.equals([]);
            expect(singletonViolationsOf(light, model)).deep.equals([]);

            await node.close();
        });
    });

    it("constructs an endpoint carrying an outer singleton below a nested node endpoint", async () => {
        const node = await createNode(singletonModel({ bridgedNodeIsNode: true }));
        const aggregator = await node.add(AggregatorEndpoint, { id: "aggregator" });

        // Stand-in model: BridgedNode is a node, so RootNode's GroupKeyManagement singleton does not reach below it
        const bridged = await aggregator.add({
            type: BridgedNodeEndpoint,
            id: "bridged",
            parts: [{ type: lightWith(GroupKeyManagementBehavior), id: "light" }],
        });

        expect(bridged.parts.has("light")).true;

        await node.close();
    });

    it("takes the conditions of the whole tree for an endpoint in no node scope", async () => {
        // Stand-in model: no device type is a node, and Asserter asserts on the root a condition that makes Identify
        // mandatory
        const model = new MatterModel(
            {},
            new DeviceTypeModel({ name: "Base", classification: "base" }),
            new DeviceTypeModel(
                { name: "Asserter", id: ASSERTER_ID, classification: "simple" },
                new ConditionModel({ name: "Rooted" }),
                new RequirementModel({ name: "Rooted", element: "condition", conformance: "M", location: "Root" }),
                new RequirementModel({ name: "Identify", id: 3, element: "serverCluster", conformance: "Rooted" }),
            ),
            new ClusterModel({ name: "Identify", id: 3 }),
        );
        model.finalize();

        const node = await createNode();
        const asserter = await node.add(lightWithoutIdentify.with(DescriptorServer), {
            id: "asserter",
            descriptor: { deviceTypeList: deviceTypeList(ASSERTER_ID) },
        });

        expect(violationsOf(asserter, model)).deep.equals([]);

        await node.close();
    });

    it("does not treat another device type's condition as known to a requirement", async () => {
        // OnOffLight's Groups requirement names a condition only Foreigner declares; the name is unknown to OnOffLight,
        // so the requirement is undecided rather than disallowed
        const model = new MatterModel(
            {},
            new DeviceTypeModel({ name: "Base", classification: "base" }),
            new DeviceTypeModel(
                { name: "Foreigner", id: 0xfff1_0010, classification: "simple" },
                new ConditionModel({ name: "Foreign" }),
            ),
            new DeviceTypeModel(
                { name: "OnOffLight", id: OnOffLightDevice.deviceType, classification: "simple" },
                new RequirementModel({ name: "Groups", id: 4, element: "serverCluster", conformance: "Foreign" }),
            ),
            new ClusterModel({ name: "Groups", id: 4 }),
        );
        model.finalize();

        const node = await createNode();
        const light = await node.add(OnOffLightDevice, { id: "light" });
        const pass = serverPass(model);

        expect(DeviceTypeConformance.check(light, pass)).deep.equals([]);

        await node.close();
    });

    it("aggregates violation errors", async () => {
        const node = await createUnjudgedNode();
        const light = await node.add(lightWithoutIdentify, { id: "light" });
        const violation: DeviceTypeViolation = {
            deviceType: "OnOffLight",
            requirement: "Identify",
            kind: "missing",
            detail: "Mandatory server cluster Identify is missing",
        };
        const error = new DeviceTypeConformanceError([new DeviceTypeViolationError(light, violation)]);

        expect(error).instanceof(MatterAggregateError);
        expect(error.errors[0]).instanceof(ImplementationError);
        expect(error.message).equals(`Endpoint ${light} violates device type requirements`);
        expect(error.errors[0].message).equals("OnOffLight Identify: Mandatory server cluster Identify is missing");
        expect(error.errors[0].endpoint).equals(light);
        expect(error.errors[0].violation).equals(violation);

        await node.close();
    });

    it("keeps the refused endpoint out of a violation error's own enumerable properties", async () => {
        const node = await createUnjudgedNode();
        const light = await node.add(lightWithoutIdentify, { id: "light" });
        const error = new DeviceTypeViolationError(light, {
            deviceType: "OnOffLight",
            requirement: "Identify",
            kind: "missing",
            detail: "Mandatory server cluster Identify is missing",
        });

        expect(Object.keys(error)).not.include("endpoint");
        expect(error.endpoint).equals(light);

        await node.close();
    });
});
