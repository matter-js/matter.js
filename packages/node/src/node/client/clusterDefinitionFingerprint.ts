/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ClusterModel, Metatype, type ValueModel } from "@matter/model";
import { ModelBounds, type TlvOfModel } from "@matter/types";

const fingerprints = new WeakMap<ClusterModel, number>();

/** The fingerprint of a cluster the model does not define. */
const UNDEFINED_CLUSTER = 0;

/**
 * A number that changes when the form of decoded attribute values of a cluster changes.
 *
 * Covers everything of the attributes that {@link TlvOfModel} uses to decode: IDs, the kind of each value, the types an
 * integer or bitmap derives from, names and IDs of struct fields, names and bit positions of bitmap members, entries of
 * lists, and which values decode as null.  Conformance, access, descriptions and other constraints do not change the
 * form of a value, so they do not change the fingerprint.
 *
 * The fingerprint is cached per cluster model, so the model must not change after first use.  It is also stored with
 * cached values, so a change to this function makes every stored cluster be read again once.
 */
export function clusterDefinitionFingerprint(cluster: ClusterModel | undefined) {
    if (cluster === undefined) {
        return UNDEFINED_CLUSTER;
    }

    let fingerprint = fingerprints.get(cluster);
    if (fingerprint === undefined) {
        const attributes = [...cluster.attributes]
            .sort((a, b) => a.id - b.id)
            .map(attribute => `${attribute.id}:${formOf(attribute, [])}`);
        fingerprints.set(cluster, (fingerprint = hashOf(attributes.join(";"))));
    }
    return fingerprint;
}

function formOf(model: ValueModel, ancestors: ValueModel[]) {
    return `${valueFormOf(model, ancestors)}${nullFormOf(model)}`;
}

/**
 * Which values of a nullable model decode as null: only null, or also an empty string or list that the model forbids.
 */
function nullFormOf(model: ValueModel) {
    if (!model.nullable) {
        return "";
    }
    switch (model.effectiveMetatype) {
        case Metatype.array:
        case Metatype.string: {
            const bounds = ModelBounds.createLengthBounds(model) ?? {};
            const minLength = "length" in bounds ? bounds.length : bounds.minLength;
            return minLength ? "?empty" : "?";
        }
        default:
            return "?";
    }
}

function valueFormOf(model: ValueModel, ancestors: ValueModel[]): string {
    if (ancestors.includes(model)) {
        return "recursive";
    }
    const path = [...ancestors, model];

    const metatype = model.effectiveMetatype;
    switch (metatype) {
        case Metatype.object:
            return `{${model.properties
                .map(field => `${field.id}=${field.propertyName}:${formOf(field, path)}`)
                .sort()
                .join()}}`;

        case Metatype.bitmap:
            return `<${baseTypesOf(model)}:${model.fields
                .map(({ title, name, constraint }) => `${title ?? name}=${constraint}`)
                .sort()
                .join()}>`;

        case Metatype.array: {
            const entry = model.conformant.fields("entry");
            return `[${entry === undefined ? "" : formOf(entry, path)}]`;
        }

        case Metatype.integer:
            return baseTypesOf(model);

        default:
            return metatype ?? Metatype.any;
    }
}

/**
 * The names of the types an integer or bitmap derives from.  Decoding an epoch type adds an offset that its base type
 * does not.
 */
function baseTypesOf(model: ValueModel) {
    const names = new Array<string>();
    for (let { base } = model; base !== undefined; { base } = base) {
        names.push(base.name);
    }
    return names.join(">");
}

/**
 * 32-bit FNV-1a.
 */
function hashOf(text: string) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    }
    return hash >>> 0;
}
