/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { clusterDefinitionFingerprint } from "#node/client/clusterDefinitionFingerprint.js";
import { AttributeElement, ClusterElement, ClusterModel, FieldElement, Matter, MatterModel } from "@matter/model";

function fingerprintOf(...attributes: AttributeElement[]) {
    const cluster = new ClusterModel(ClusterElement({ id: 0xfff1fc01, name: "Custom" }, ...attributes));
    new MatterModel({}, ...Matter.children.map(child => child.clone()), cluster);
    return clusterDefinitionFingerprint(cluster);
}

function value(type: string, ...fields: FieldElement[]) {
    return AttributeElement({ id: 0, name: "Value", type, conformance: "O" }, ...fields);
}

describe("clusterDefinitionFingerprint", () => {
    const flags = (name: string, bit: string) => value("map8", FieldElement({ name, constraint: bit }));
    const struct = (name: string, id: number, type = "uint8") => value("struct", FieldElement({ name, id, type }));
    const list = (type: string) => value("list", FieldElement({ name: "entry", type }));

    const bounded = (type: string, constraint: string, quality?: string) =>
        AttributeElement(
            { id: 0, name: "Value", type, constraint, quality },
            ...(type === "list" ? [FieldElement({ name: "entry", type: "uint8" })] : []),
        );

    const different: Record<string, [AttributeElement, AttributeElement]> = {
        "the kind of a value": [value("uint8"), flags("First", "0")],
        "an integer type with another decoding": [value("uint32"), value("epoch-s")],
        "the name of a bit": [flags("First", "0"), flags("Other", "0")],
        "the position of a bit": [flags("First", "0"), flags("First", "1")],
        "the width of a bit field": [flags("First", "0 to 2"), flags("First", "0 to 3")],
        "the name of a struct field": [struct("First", 0), struct("Other", 0)],
        "the ID of a struct field": [struct("First", 0), struct("First", 1)],
        "the type of a struct field": [struct("First", 0), struct("First", 0, "string")],
        "the type of a list entry": [list("uint8"), list("string")],
        "a value that can be null": [bounded("uint8", "max 5"), bounded("uint8", "max 5", "X")],
        "an empty list that decodes as null": [bounded("list", "max 5", "X"), bounded("list", "min 1", "X")],
        "an empty string that decodes as null": [bounded("string", "max 5", "X"), bounded("string", "1 to 5", "X")],
        "the width of a bitmap": [value("map8"), value("map16")],
        "the ID of an attribute": [value("uint8"), AttributeElement({ id: 1, name: "Value", type: "uint8" })],
    };

    for (const [what, [a, b]] of Object.entries(different)) {
        it(`changes with ${what}`, () => {
            expect(fingerprintOf(a)).not.equal(fingerprintOf(b));
        });
    }

    it("changes when an attribute is added", () => {
        expect(fingerprintOf(value("uint8"))).not.equal(fingerprintOf());
    });

    it("does not change with the order of fields", () => {
        const first = FieldElement({ name: "First", id: 0, type: "uint8" });
        const second = FieldElement({ name: "Second", id: 1, type: "string" });

        expect(fingerprintOf(value("struct", first, second))).equal(fingerprintOf(value("struct", second, first)));
    });

    it("does not change with conformance, constraint, access or description", () => {
        const annotated = AttributeElement({
            id: 0,
            name: "Value",
            type: "uint8",
            conformance: "M",
            constraint: "max 5",
            access: "R A",
            description: "A value",
        });

        expect(fingerprintOf(annotated)).equal(fingerprintOf(value("uint8")));
    });

    it("is equal for a copy of a cluster and distinct from a missing cluster", () => {
        const copy = new MatterModel({}, ...Matter.children.map(child => child.clone()));

        for (const cluster of Matter.clusters) {
            if (cluster.id === undefined) {
                continue;
            }
            const fingerprint = clusterDefinitionFingerprint(cluster);
            expect(clusterDefinitionFingerprint(copy.clusters(cluster.id))).equal(fingerprint);
            expect(fingerprint).not.equal(clusterDefinitionFingerprint(undefined));
        }
    });
});
