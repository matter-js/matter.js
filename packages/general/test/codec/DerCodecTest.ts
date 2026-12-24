/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    ContextTagged,
    DatatypeOverride,
    DerBitString,
    DerCodec,
    DerError,
    DerRawUint,
    DerType,
} from "#codec/DerCodec.js";
import { X520 } from "#crypto/X520.js";
import { X962 } from "#index.js";

import { b$, Bytes } from "#util/Bytes.js";

const DECODED = {
    request: {
        version: 0,
        subject: { organization: X520.OrganisationName("CSR") },
        publicKey: X962.PublicKeyEcPrime256v1(
            Bytes.fromHex(
                "00044BD687ABD29B59D8B12E8C6614BD1664ADB2D402455B6CA3EF4E581E3BE344B83212E614F27EA4EEC8F31C75747438739B1D451A7EAB3A30542A0A7D1882A459",
            ),
        ),
        endSignedBytes: ContextTagged(0),
    },
    signAlgorithm: X962.EcdsaWithSHA256,
    signature: DerBitString(
        Bytes.fromHex(
            "00304602210080861AD536EFF01CAD42816A8172F71BE3E4FD7230CF73A45E34945FE89D5D7202210087FC1F47ADB6D150580706865E2E21E2963C9C15006B64DAB5658BFB980A2AD3",
        ),
    ),
};

const ENCODED = Bytes.fromHex(
    "3081cb3071020100300e310c300a060355040a0c03435352305a301306072a8648ce3d020106082a8648ce3d03010703430000044bd687abd29b59d8b12e8c6614bd1664adb2d402455b6ca3ef4e581e3be344b83212e614f27ea4eec8f31c75747438739b1d451a7eab3a30542a0a7d1882a459a000300a06082a8648ce3d040302034a0000304602210080861ad536eff01cad42816a8172f71be3e4fd7230cf73a45e34945fe89d5d7202210087fc1f47adb6d150580706865e2e21e2963c9c15006b64dab5658bfb980a2ad3",
);

function expectHex(array: Bytes, hex: string) {
    expect(Bytes.toHex(array)).equals(hex);
}

describe("DerCodec", () => {
    describe("encode", () => {
        it("encodes a message", () => {
            const result = DerCodec.encode(DECODED);

            expect(Bytes.toHex(result)).equal(Bytes.toHex(ENCODED));
        });
    });

    describe("DER encode datatypes", () => {
        it("encodes Numbers correctly", () => {
            expectHex(DerCodec.encode(100), "020164");
            expectHex(DerCodec.encode(10000000), "020400989680");
            expectHex(DerCodec.encode(BigInt("0x123456789")), "02050123456789");
            expectHex(DerCodec.encode(BigInt("0x1234567890")), "02051234567890");
            expectHex(DerCodec.encode(BigInt("0x1234567890")), "02051234567890");
            expectHex(DerCodec.encode(BigInt("0x1234567890abcdef")), "02081234567890abcdef");
            expectHex(DerCodec.encode(BigInt("0x1234567890abcdef01234567890")), "020e01234567890abcdef01234567890");
            expectHex(
                DerCodec.encode(BigInt("0x1234567890abcdef01234567890abcdef0123456")),
                "02141234567890abcdef01234567890abcdef0123456",
            );
            expectHex(
                DerCodec.encode(
                    DatatypeOverride(DerType.Integer, Bytes.fromHex("1234567890abcdef01234567890abcdef0123456")),
                ),
                "02141234567890abcdef01234567890abcdef0123456",
            );
        });

        it("encodes BitStrings correctly", () => {
            expectHex(DerCodec.encode(DatatypeOverride(DerType.BitString, 0)), "03020800");
            expectHex(DerCodec.encode(DatatypeOverride(DerType.BitString, 1)), "03020780");
            expectHex(DerCodec.encode(DatatypeOverride(DerType.BitString, 0x60)), "03020106");
        });

        it("encodes DateTime correctly", () => {
            expectHex(DerCodec.encode(new Date("2024-04-04 15:30:45Z")), "170d3234303430343135333034355a");
        });

        it("encodes special non-well defined GeneralizedDate correctly", () => {
            expectHex(DerCodec.encode(X520.NON_WELL_DEFINED_DATE), "180f39393939313233313233353935395a");
        });

        it("encodes uints correctly on optimized path", () => {
            expectHex(DerCodec.encode(DerRawUint(b$`00`)), "020100");
            expectHex(DerCodec.encode(DerRawUint(b$`0000`)), "020100");
            expectHex(DerCodec.encode(DerRawUint(b$`01`)), "020101");
            expectHex(DerCodec.encode(DerRawUint(b$`0001`)), "020101");
            expectHex(DerCodec.encode(DerRawUint(b$`80`)), "02020080");
            expectHex(DerCodec.encode(DerRawUint(b$`0080`)), "02020080");
        });
    });

    describe("decodeDate", () => {
        const time = (tag: DerType, text: string) => ({ _tag: tag, _bytes: Bytes.fromString(text) });

        for (const [text, iso] of [
            ["491231235959Z", "2049-12-31T23:59:59.000Z"],
            ["500101000000Z", "1950-01-01T00:00:00.000Z"],
        ]) {
            it(`decodes UTCTime ${text}`, () => {
                expect(DerCodec.decodeDate(time(DerType.UtcDate, text)).toISOString()).equals(iso);
            });
        }

        it("decodes GeneralizedTime", () => {
            expect(DerCodec.decodeDate(time(DerType.GeneralizedTime, "99991231235959Z")).toISOString()).equals(
                "9999-12-31T23:59:59.000Z",
            );
        });

        it("decodes a GeneralizedTime year below 100 as itself", () => {
            expect(DerCodec.decodeDate(time(DerType.GeneralizedTime, "00490101000000Z")).getUTCFullYear()).equals(49);
        });

        for (const [iso, tag] of [
            ["1949-12-31T23:59:59Z", DerType.GeneralizedTime],
            ["1950-01-01T00:00:00Z", DerType.UtcDate],
            ["2049-12-31T23:30:00Z", DerType.UtcDate],
            ["2050-01-01T00:30:00Z", DerType.GeneralizedTime],
        ] as const) {
            it(`encodes ${iso} as ${DerType[tag]} and decodes it back`, () => {
                const node = DerCodec.decode(DerCodec.encode(new Date(iso)));
                expect(node._tag).equals(tag);
                expect(DerCodec.decodeDate(node).getTime()).equals(new Date(iso).getTime());
            });
        }

        it("decodes what encode wrote", () => {
            const date = new Date("2031-02-03T04:05:06Z");
            expect(DerCodec.decodeDate(DerCodec.decode(DerCodec.encode(date))).getTime()).equals(date.getTime());
        });

        for (const [description, tag, text] of [
            ["UTCTime without seconds", DerType.UtcDate, "2501010000Z"],
            ["UTCTime with a time zone offset", DerType.UtcDate, "250101000000+0100"],
            ["GeneralizedTime with fractional seconds", DerType.GeneralizedTime, "20250101000000.5Z"],
            ["a four-digit year in UTCTime", DerType.UtcDate, "20250101000000Z"],
            ["a day the month lacks", DerType.UtcDate, "250230000000Z"],
            ["an hour past 23", DerType.UtcDate, "250101240000Z"],
            ["month 00", DerType.UtcDate, "250001000000Z"],
            ["month 13", DerType.UtcDate, "251301000000Z"],
            ["day 00", DerType.UtcDate, "250100000000Z"],
            ["a minute past 59", DerType.UtcDate, "250101006000Z"],
            ["a second past 59", DerType.UtcDate, "250101000060Z"],
            ["another tag", DerType.OctetString, "250101000000Z"],
        ] as const) {
            it(`rejects ${description}`, () => {
                expect(() => DerCodec.decodeDate(time(tag, text))).throws(DerError);
            });
        }

        it("rejects a missing node", () => {
            expect(() => DerCodec.decodeDate(undefined)).throws(DerError, /Missing time/);
        });
    });

    describe("decode", () => {
        it("rejects empty data", () => {
            expect(() => DerCodec.decode(new Uint8Array(0))).throws(DerError, /DER data is truncated/);
        });

        it("rejects data whose declared length exceeds the buffer", () => {
            // SEQUENCE claiming 16 content bytes with only 2 present
            expect(() => DerCodec.decode(b$`301000ff`)).throws(DerError, /DER data is truncated/);
        });

        it("rejects a long-form length whose high bit would make it negative", () => {
            // OCTET STRING with a 4-byte length of 0x80000000
            expect(() => DerCodec.decode(b$`048480000000`)).throws(DerError, /DER data is truncated/);
        });

        it("rejects the indefinite-length encoding", () => {
            // OCTET STRING with the BER indefinite-length marker, which DER forbids
            expect(() => DerCodec.decode(b$`0480ffff`)).throws(DerError, /indefinite-length/);
        });

        it("rejects a long-form length longer than a safe integer", () => {
            // OCTET STRING with a 7-byte length
            expect(() => DerCodec.decode(b$`0487ffffffffffffff`)).throws(DerError, /exceeds the 6 byte maximum/);
        });

        it("rejects a truncated nested element", () => {
            // SEQUENCE of 2 bytes containing an INTEGER claiming 8 content bytes
            expect(() => DerCodec.decode(b$`30020208`)).throws(DerError, /DER data is truncated/);
        });
    });
});
