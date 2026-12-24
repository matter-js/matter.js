/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { decamelize, InternalError } from "#general";
import {
    type ClusterModel,
    ClusterVariance,
    type Conformance,
    DeviceTypeConformance,
    type DeviceTypeFacts,
    type DeviceTypeModel,
    DeviceTypeValidationPass,
    FeatureSelectionViolations,
    MatterModel,
    type RequirementModel,
    RequirementResolver,
} from "#model";
import type { Block } from "../util/TsFile.js";
import { ClusterRequirements } from "./ClusterRequirements.js";
import type { EndpointFile } from "./EndpointFile.js";
import { DESCRIPTOR_CLUSTER_ID, reportRequirementLost } from "./requirement-coverage.js";

const MANDATORY_PART_ENDPOINTS = ["RootEndpoint", "AggregatorEndpoint", "BridgedNodeEndpoint"];

/**
 * Does the feature selection a device type mandates satisfy every combination the cluster forbids?
 *
 * A cluster that requires a choice is only satisfied by a member of that choice. Counting the mandated features
 * instead would accept a device type that mandates an unrelated feature and ship an endpoint whose feature
 * combination the cluster itself rejects.
 *
 * A cluster we cannot assess keeps the requirement that the application select features itself.
 */
function selectionIsLegal(cluster: ClusterModel, mandated: string[]) {
    if (!mandated.length) {
        return false;
    }

    return FeatureSelectionViolations(cluster, new Set(mandated))?.length === 0;
}

/**
 * Say what the specification actually states about a requirement.
 *
 * A provisional cluster reads as optional here, which is intended and lets an application exercise it and still
 * certify.  Reporting that outcome as though it were the specification's own statement tells the reader the cluster is
 * optional when the specification says it becomes mandatory once the provisional status lifts.
 */
function describeConformance(conformance: Conformance, kind: "mandatory" | "optional") {
    if (kind === "mandatory") {
        return "required by the Matter specification.";
    }

    if (conformance.isProvisional) {
        return `provisional per the Matter specification (conformance ${conformance}), so it is treated as optional.`;
    }

    return "optional per the Matter specification.";
}

/**
 * The server cluster requirements of Base that an endpoint of {@link deviceType} built from its generated type would
 * violate, as a server node judges the endpoint before adding the Base servers it lacks: with the clusters the device
 * type mandates, and the Descriptor server every endpoint receives.
 *
 * @see {@link MatterSpecification.v161.Device} § 1.1.7
 */
function missingBaseServersOf(deviceType: DeviceTypeModel, model: MatterModel) {
    const mandatedClusters = (element: "serverCluster" | "clientCluster") => {
        const clusters = new Array<ClusterModel>();
        for (const requirement of deviceType.requirements) {
            if (requirement.element !== element || !requirement.isMandatory) {
                continue;
            }
            const cluster = RequirementResolver.clusterOf(requirement);
            if (cluster !== undefined) {
                clusters.push(cluster);
            }
        }
        return clusters;
    };
    const servers = mandatedClusters("serverCluster");
    const clients = mandatedClusters("clientCluster");

    const facts: DeviceTypeFacts<DeviceTypeModel> = {
        parentOf: () => undefined,
        partsOf: () => [],
        isPresent: () => true,
        deviceTypeIdsOf: ({ id }) => [id],
        serverClustersOf: () => servers,
        clientClustersOf: () => clients,
        elementsOf: (_endpoint, cluster) => {
            throw new InternalError(`Judging Base servers read the elements of ${cluster.name}`);
        },
        statedConditionsOf: () => [],
        nodeConditionsOf: () => [],
        describe: ({ name }) => name,
    };

    return DeviceTypeConformance.missingBaseServersOf(deviceType, new DeviceTypeValidationPass(facts, model)).filter(
        ({ id }) => id !== DESCRIPTOR_CLUSTER_ID,
    );
}

type ClusterDetail = {
    requirement: RequirementModel;
    definition: ClusterModel;

    /**
     * Resolved before variance is decided, because a device type that mandates the features a cluster needs has
     * already answered the question variance asks.
     */
    requirements: ClusterRequirements;
};

/**
 * Analyzes endpoint clusters and generates definitions.
 */
export class RequirementGenerator {
    default = Array<string>();
    mandatoryWithExtension?: ClusterModel[];

    #mandatory = Array<ClusterDetail>();
    #optional = Array<ClusterDetail>();
    #mandatoryBlock?: Block;
    #optionalBlock?: Block;
    #requirementsBlock: Block | undefined;
    #mandatoryParts = false;

    constructor(
        private file: EndpointFile,
        private type: "client" | "server",
    ) {
        const model = file.model.owner(MatterModel);
        if (!model) {
            throw new InternalError(`Device type ${file.model.name} belongs to no MatterModel`);
        }
        const clusterReqs = this.file.model.requirements.filter(r => r.element === `${type}Cluster`);

        // A requirement the device type states for a cluster Base mandates keeps its nested requirements
        const baseMandated = new Set<number>();
        if (type === "server" && file.model.id !== undefined) {
            for (const baseServer of missingBaseServersOf(file.model, model)) {
                if (baseServer.id === undefined) {
                    continue;
                }
                baseMandated.add(baseServer.id);
                if (!clusterReqs.some(({ id }) => id === baseServer.id)) {
                    clusterReqs.push(baseServer);
                }
            }
        }

        if (type === "server" && MANDATORY_PART_ENDPOINTS.includes(file.definitionName)) {
            this.#mandatoryParts = true;
            this.default.push("Parts");
            this.default.push("Index");
        }

        for (const requirement of clusterReqs) {
            const definition = RequirementResolver.clusterOf(requirement);
            if (!definition) {
                reportRequirementLost(
                    `Skipping ${file.model.name} ${type} requirement for unknown cluster ${requirement.name}`,
                );
                continue;
            }

            if (definition.id === undefined || requirement.isDisallowed || requirement.isObsolete) {
                continue;
            }

            const requirements = new ClusterRequirements(this.file, definition, requirement);

            // Every server endpoint receives a DescriptorServer, so a device type needs a generated one only for what
            // it states beyond the base implementation
            const isDescriptor = type === "server" && definition.id === DESCRIPTOR_CLUSTER_ID;
            if (isDescriptor && !requirements.isSpecialized) {
                continue;
            }

            const detail = { requirement, definition, requirements };

            // The translator states a Descriptor requirement without conformance, but Base mandates Descriptor
            if (requirement.isMandatory || isDescriptor || baseMandated.has(definition.id)) {
                const variance = ClusterVariance(definition);

                if (variance.requiresFeatures && !selectionIsLegal(definition, requirements.mandatoryFeatureNames)) {
                    if (!this.mandatoryWithExtension) {
                        this.mandatoryWithExtension = [];
                    }
                    this.mandatoryWithExtension.push(definition);
                } else {
                    this.default.push(definition.name);
                }

                this.#mandatory.push(detail);
            } else {
                this.#optional.push(detail);
            }
        }
    }

    generate() {
        // Nothing below may touch the optional block before the mandatory one, or an empty mandatory block
        // materialises after it
        if (this.#mandatoryParts) {
            this.file.addImport("!node/behavior/system/parts/PartsBehavior.js", "PartsBehavior");
            this.file.addImport("!node/behavior/system/index/IndexBehavior.js", "IndexBehavior");
            this.mandatoryBlock.atom("Parts", "PartsBehavior");
            this.mandatoryBlock.atom("Index", "IndexBehavior");
        }

        for (const detail of this.#mandatory) {
            this.#generateOne(detail, this.mandatoryBlock, "mandatory");
        }

        for (const detail of this.#optional) {
            this.#generateOne(detail, this.optionalBlock, "optional");
        }

        return this.#requirementsBlock;
    }

    reference(name: string, mandatory = true) {
        return `${this.file.requirementsName}.${this.type}.${mandatory ? "mandatory" : "optional"}.${name}`;
    }

    private get mandatoryBlock() {
        if (this.#mandatoryBlock === undefined) {
            this.#mandatoryBlock = this.#requirements.expressions("mandatory: {", "}");
        }
        return this.#mandatoryBlock;
    }

    private get optionalBlock() {
        if (this.#optionalBlock === undefined) {
            this.#optionalBlock = this.#requirements.expressions("optional: {", "}");
        }
        return this.#optionalBlock;
    }

    get #requirements() {
        if (!this.#requirementsBlock) {
            this.#requirementsBlock = this.file.requirements.expressions(`export const ${this.type} = {`, "}");
        }
        return this.#requirementsBlock;
    }

    #generateOne(detail: ClusterDetail, target: Block, kind: "mandatory" | "optional") {
        let name;
        const prefix = `!behaviors/${decamelize(detail.definition.name)}/${detail.definition.name}`;
        if (this.type === "server") {
            name = `${detail.definition.name}Server`;
            this.file.addImport(`${prefix}Server.js`, `${name} as Base${name}`);
        } else {
            name = `${detail.definition.name}Client`;
            this.file.addImport(`${prefix}Client.js`, `${name} as Base${name}`);
        }

        const definition = this.file.definitions.builder(`export const ${name} = Base${name}`);

        const { requirements } = detail;

        if (requirements.mandatoryFeatures.length) {
            const extended = definition.expressions("with(", ")");
            for (const feature of requirements.mandatoryFeatures) {
                extended.value(feature);
            }
        }

        if (requirements.defaults) {
            const defaults = definition.expressions("set(", ")");
            defaults.value(requirements.defaults);
        }

        if (requirements.alterations) {
            const altered = definition.expressions("alter(", ")");
            altered.value(requirements.alterations);
        }

        let documentation = `The ${detail.definition.name} cluster is ${describeConformance(detail.requirement.conformance, kind)}`;

        if (requirements.isSpecialized) {
            documentation += `\nThis version of {@link ${name}} is specialized per the specification.`;
        } else {
            documentation += `\nWe provide this alias to the default implementation {@link ${name}} for convenience.`;
        }

        definition.document(documentation);

        target.builder(`${detail.definition.name}: ${name}`);
    }
}
