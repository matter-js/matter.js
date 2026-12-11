/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { LocalActorContext } from "#behavior/context/server/LocalActorContext.js";
import { FieldElement } from "@matter/model";
import { Val } from "@matter/protocol";
import { BitmapEncodedValue, encodedBitmapValue } from "@matter/types";
import { TestStruct } from "./value-utils.js";

// flag is bit 0, level bits 1-2; bit 7 is not named
function decodedBits(flag: boolean, level: number, encoded: number) {
    const bits: Val.Struct = { flag, level };
    Object.defineProperty(bits, BitmapEncodedValue, { value: encoded });
    return bits;
}

function TestBits(bits: Val.Struct) {
    return TestStruct(
        {
            bits: {
                type: "map8",
                children: [
                    FieldElement({ name: "flag", constraint: "0" }),
                    FieldElement({ name: "level", constraint: "1 to 2" }),
                ],
            },
        },
        { bits },
    );
}

describe("BitmapManager", () => {
    it("offers the decoded value including a bit no field names", () => {
        const struct = TestBits(decodedBits(true, 2, 0b1000_0101));
        expect(encodedBitmapValue(struct.fields.bits)).equal(0b1000_0101);
    });

    it("clears the decoded value on a local change", async () => {
        const struct = TestBits(decodedBits(true, 2, 0b1000_0101));
        await LocalActorContext.act("test", cx => {
            (struct.reference(cx).bits as Val.Struct).flag = false;
        });
        expect(encodedBitmapValue(struct.fields.bits)).undefined;
    });

    it("does not enumerate the decoded value", () => {
        const struct = TestBits(decodedBits(true, 2, 0b1000_0101));
        expect(Object.keys(struct.fields.bits as Val.Struct)).deep.equal(["flag", "level"]);
    });
});
