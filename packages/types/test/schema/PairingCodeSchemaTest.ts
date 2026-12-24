/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { VendorId } from "#datatype/VendorId.js";
import {
    assertValidPayloadIdentity,
    CommissioningFlowType,
    DiscoveryCapabilitiesSchema,
    INVALID_PASSCODES,
    isValidPasscode,
    ManualPairingCodeCodec,
    type ManualPairingData,
    PASSCODE_MAX,
    PASSCODE_MIN,
    type QrCodeData,
    QrCodeTlvDataDefaultFields,
    QrPairingCodeCodec,
} from "#schema/PairingCodeSchema.js";
import { TlvUInt8 } from "#tlv/TlvNumber.js";
import { TlvField, TlvObject } from "#tlv/TlvObject.js";
import { TlvString } from "#tlv/TlvString.js";
import { Bytes, UnexpectedDataError } from "@matter/general";

const QR_CODE = "MT:YNJV7VSC00CMVH7SR00";
const QR_CODE_DATA: QrCodeData = {
    version: 0,
    vendorId: 9050,
    productId: 65279,
    flowType: CommissioningFlowType.Standard,
    discoveryCapabilities: DiscoveryCapabilitiesSchema.encode({
        onIpNetwork: false,
        ble: true,
    }),
    discriminator: 2976,
    passcode: 34567890,
    tlvData: undefined,
};

const QR_CODE_WITHTLV = "MT:YNJV7VSC00CMVH7E4810AK00";
const QR_CODE_WITHTLV_DATA: QrCodeData = {
    ...QR_CODE_DATA,
    tlvData: Bytes.fromHex("010203"),
};

const MULTI_QR_CODE = QR_CODE + "*" + QR_CODE_WITHTLV.slice(3);
const MULTI_QR_CODE_DATA = [QR_CODE_DATA, QR_CODE_WITHTLV_DATA];

type MANUAL_PAIRING_DATA_CODE = {
    data: ManualPairingData;
    code: string;
};

const MANUAL_PAIRING_DATA_CODES: Array<MANUAL_PAIRING_DATA_CODE> = [
    {
        data: {
            discriminator: 2976,
            shortDiscriminator: 11,
            passcode: 34567890,
        },
        code: "26318621095",
    },
    {
        data: {
            discriminator: 10,
            shortDiscriminator: 0,
            passcode: 23456780,
        },
        code: "0112 761 4316",
    },
    {
        data: {
            discriminator: 2001,
            shortDiscriminator: 7,
            passcode: 23456789,
        },
        code: "1604-371-4310",
    },
];

describe("QrPairingCodeCodec", () => {
    describe("encode", () => {
        it("encodes the data", () => {
            const result = QrPairingCodeCodec.encode([QR_CODE_DATA]);

            expect(result).equal(QR_CODE);
        });

        it("encodes the data with TLV Data", () => {
            const result = QrPairingCodeCodec.encode([QR_CODE_WITHTLV_DATA]);

            expect(result).equal(QR_CODE_WITHTLV);
        });

        it("encodes the data of a multi qrcode", () => {
            const result = QrPairingCodeCodec.encode(MULTI_QR_CODE_DATA);

            expect(result).equal(MULTI_QR_CODE);
        });
    });

    describe("decode", () => {
        it("decodes the data", () => {
            const result = QrPairingCodeCodec.decode(QR_CODE);

            expect(result).deep.equal([QR_CODE_DATA]);
        });

        it("decodes the data with TLV Data", () => {
            const result = QrPairingCodeCodec.decode(QR_CODE_WITHTLV);

            expect(result).deep.equal([QR_CODE_WITHTLV_DATA]);
        });

        it("decodes the data of a multi qrcode", () => {
            const result = QrPairingCodeCodec.decode(MULTI_QR_CODE);

            expect(result).deep.equal(MULTI_QR_CODE_DATA);
        });
    });

    describe("round-trip", () => {
        it("round-trips a short numeric passcode", () => {
            const shortPasscodeQr: QrCodeData = {
                ...QR_CODE_DATA,
                passcode: 1,
            };

            const encoded = QrPairingCodeCodec.encode([shortPasscodeQr]);
            const decoded = QrPairingCodeCodec.decode(encoded);
            expect(decoded[0].passcode).equal(1);
        });
    });

    describe("length validation", () => {
        // § 5.1.3.2's 255 characters carry 1120 bits (140 octets) of TLV data beyond the 11-byte
        // structure, which only adds up with the `MT:` prefix counted
        function tlvDataOf(length: number) {
            return Bytes.concat(
                Bytes.fromHex(`152c82${length.toString(16)}`),
                Bytes.fromString("1".repeat(length)),
                Bytes.fromHex("18"),
            );
        }

        it("encodes a payload of the maximum length", () => {
            const encoded = QrPairingCodeCodec.encode([{ ...QR_CODE_DATA, tlvData: tlvDataOf(135) }]);

            expect(encoded.length).equal(255);
        });

        it("rejects a payload one base38 group past it", () => {
            expect(() => QrPairingCodeCodec.encode([{ ...QR_CODE_DATA, tlvData: tlvDataOf(136) }])).throw(
                "Encoded pairing code is too long: 257 characters (max 255)",
            );
        });
    });

    describe("passcode validation", () => {
        it("rejects encoding an invalid passcode", () => {
            expect(() => QrPairingCodeCodec.encode([{ ...QR_CODE_DATA, passcode: 12345678 }])).throw(
                "Invalid passcode 12345678",
            );
        });

        it("rejects decoding an invalid passcode", () => {
            // MT:YNJV7VSC00ANG46Y900 carries passcode 12345678
            expect(() => QrPairingCodeCodec.decode("MT:YNJV7VSC00ANG46Y900")).throw("Invalid passcode 12345678");
        });

        it("decodes an invalid passcode when validation is disabled", () => {
            const decoded = QrPairingCodeCodec.decode("MT:YNJV7VSC00ANG46Y900", false);
            expect(decoded[0].passcode).equal(12345678);
        });
    });

    describe("version validation", () => {
        it("rejects encoding a reserved version", () => {
            expect(() => QrPairingCodeCodec.encode([{ ...QR_CODE_DATA, version: 1 }])).throw(
                "Unsupported onboarding payload version 1",
            );
        });

        it("rejects decoding a reserved version", () => {
            // MT:ZNJV7VSC00CMVH7SR00 carries version 1
            expect(() => QrPairingCodeCodec.decode("MT:ZNJV7VSC00CMVH7SR00")).throw(
                "Unsupported onboarding payload version 1",
            );
        });

        it("decodes a reserved version when validation is disabled", () => {
            const decoded = QrPairingCodeCodec.decode("MT:ZNJV7VSC00CMVH7SR00", false);
            expect(decoded[0].version).equal(1);
        });
    });

    describe("vendor and product identifier validation", () => {
        it("rejects decoding a product ID of 0 beside a real vendor ID", () => {
            expect(() => QrPairingCodeCodec.decode("MT:Y.K904KP00KA0648G00")).throw(
                "An onboarding payload naming vendor ID 65521 must name a product too",
            );
        });

        it("reports an unspecified vendor and product as absent, not as 0", () => {
            const [decoded] = QrPairingCodeCodec.decode("MT:000004KP00KA0648G00");

            expect(decoded.vendorId).equal(undefined);
            expect(decoded.productId).equal(undefined);
        });

        it("writes an absent identifier back as the 0 the wire carries", () => {
            const [decoded] = QrPairingCodeCodec.decode("MT:000004KP00KA0648G00");

            expect(QrPairingCodeCodec.encode([decoded])).equal("MT:000004KP00KA0648G00");
        });

        it("rejects decoding a vendor ID past the last test vendor", () => {
            expect(() => QrPairingCodeCodec.decode("MT:U34J029Q00KA0648G00")).throw("Invalid vendor ID 65525");
        });

        it("decodes either when validation is disabled", () => {
            expect(QrPairingCodeCodec.decode("MT:Y.K904KP00KA0648G00", false)[0].productId).equal(undefined);
            expect(QrPairingCodeCodec.decode("MT:U34J029Q00KA0648G00", false)[0].vendorId).equal(65525);
        });
    });

    describe("Encode/Decode TlvData", () => {
        it("encodes and decodes just serialNumber as string", () => {
            const tlvData = Bytes.fromHex("152C000A3132333435363738393018"); // from Specs

            const decoded = QrPairingCodeCodec.decodeTlvData(Bytes.of(tlvData));

            expect(decoded).deep.equal({
                serialNumber: "1234567890",
            });

            const encoded = QrPairingCodeCodec.encodeTlvData(decoded);

            expect(encoded).deep.equal(tlvData);
        });

        it("encodes and decodes just serialNumber as number", () => {
            const data = {
                serialNumber: 1234567890,
            };

            const encoded = QrPairingCodeCodec.encodeTlvData(data);

            expect(encoded).deep.equal(Bytes.fromHex("152600d202964918"));

            const decoded = QrPairingCodeCodec.decodeTlvData(encoded);

            expect(decoded).deep.equal(data);
        });

        it("encodes and decodes serial and vendor specific field with custom schema", () => {
            const tlvData = Bytes.fromHex("152C810656656E646F722C000A3132333435363738393018"); // from Specs

            const customSchema = TlvObject({
                vendorTag01: TlvField(0x81, TlvString),
                ...QrCodeTlvDataDefaultFields,
            });

            const decoded = QrPairingCodeCodec.decodeTlvData(tlvData, customSchema);

            expect(decoded).deep.equal({
                vendorTag01: "Vendor",
                serialNumber: "1234567890",
            });

            const encoded = QrPairingCodeCodec.encodeTlvData(decoded, customSchema);

            expect(encoded).deep.equal(tlvData);
        });

        describe("PBKDF both-or-neither", () => {
            const SALT = Bytes.fromHex("00112233445566778899aabbccddeeff");
            const BOTH = Bytes.fromHex("152501e80330021000112233445566778899aabbccddeeff18");
            const ITERATIONS_ONLY = Bytes.fromHex("152501e80318");
            const SALT_ONLY = Bytes.fromHex("1530021000112233445566778899aabbccddeeff18");

            it("encodes and decodes both PBKDF parameters together", () => {
                const data = { pbkdfIterations: 1000, pbkdfSalt: SALT };
                const encoded = QrPairingCodeCodec.encodeTlvData(data);
                expect(encoded).deep.equal(BOTH);
                expect(QrPairingCodeCodec.decodeTlvData(encoded)).deep.equal(data);
            });

            it("rejects encoding PBKDF iterations without salt", () => {
                expect(() => QrPairingCodeCodec.encodeTlvData({ pbkdfIterations: 1000 })).throw(
                    "PBKDF iteration count and salt must both be present or both absent",
                );
            });

            it("rejects encoding PBKDF salt without iterations", () => {
                expect(() => QrPairingCodeCodec.encodeTlvData({ pbkdfSalt: SALT })).throw(
                    "PBKDF iteration count and salt must both be present or both absent",
                );
            });

            it("rejects decoding PBKDF iterations without salt", () => {
                expect(() => QrPairingCodeCodec.decodeTlvData(ITERATIONS_ONLY)).throw(
                    "PBKDF iteration count and salt must both be present or both absent",
                );
            });

            it("rejects decoding PBKDF salt without iterations", () => {
                expect(() => QrPairingCodeCodec.decodeTlvData(SALT_ONLY)).throw(
                    "PBKDF iteration count and salt must both be present or both absent",
                );
            });
        });

        describe("manufacturer tag range", () => {
            it("rejects decoding a reserved-range top-level tag", () => {
                // 1524050118 = anonymous structure with context tag 0x05 (reserved range)
                expect(() => QrPairingCodeCodec.decodeTlvData(Bytes.fromHex("1524050118"))).throw(
                    "Reserved onboarding payload TLV tag",
                );
                expect(() => QrPairingCodeCodec.decodeTlvData(Bytes.fromHex("15247f0118"))).throw(
                    "Reserved onboarding payload TLV tag",
                );
            });

            it("rejects encoding a reserved-range tag from a custom schema", () => {
                const reservedSchema = TlvObject({ extra: TlvField(0x05, TlvUInt8) });
                expect(() => QrPairingCodeCodec.encodeTlvData({ extra: 1 }, reservedSchema)).throw(
                    "Reserved onboarding payload TLV tag",
                );
            });

            it("rejects a non-context-specific top-level tag", () => {
                // 154400000118 = structure with a common-profile-16 tag; 15040118 = structure with an anonymous member
                expect(() => QrPairingCodeCodec.decodeTlvData(Bytes.fromHex("154400000118"))).throw(
                    "must use context-specific tags",
                );
                expect(() => QrPairingCodeCodec.decodeTlvData(Bytes.fromHex("15040118"))).throw(
                    "must use context-specific tags",
                );
            });

            it("accepts a manufacturer-specific tag in range 0x80-0xFF", () => {
                const mfgSchema = TlvObject({ vendor: TlvField(0x80, TlvUInt8) });
                const bytes = Bytes.fromHex("1524800718");
                const decoded = QrPairingCodeCodec.decodeTlvData(bytes, mfgSchema);
                expect(decoded).deep.equal({ vendor: 7 });
                expect(QrPairingCodeCodec.encodeTlvData(decoded, mfgSchema)).deep.equal(bytes);
            });
        });
    });
});

describe("assertValidPayloadIdentity", () => {
    it("reads a wire 0 the same as an absent identifier", () => {
        // What a caller encoding a payload passes, before any decode has normalised it
        expect(() => assertValidPayloadIdentity(0xfff1, 0)).throw(
            "An onboarding payload naming vendor ID 65521 must name a product too",
        );
        expect(() => assertValidPayloadIdentity(0xfff1, undefined)).throw(
            "An onboarding payload naming vendor ID 65521 must name a product too",
        );
    });

    it("accepts a payload that names neither, however it spells them", () => {
        expect(() => assertValidPayloadIdentity(0, 0)).not.throw();
        expect(() => assertValidPayloadIdentity(undefined, undefined)).not.throw();
        expect(() => assertValidPayloadIdentity(0, undefined)).not.throw();
    });

    it("rejects a vendor past the last test vendor whichever form it arrives in", () => {
        expect(() => assertValidPayloadIdentity(0xfff5, 0x8001)).throw("Invalid vendor ID 65525");
    });
});

describe("ManualPairingCodeCodec", () => {
    describe("encode", () => {
        it("encodes the data", () => {
            for (const pairingCode of MANUAL_PAIRING_DATA_CODES) {
                const result = ManualPairingCodeCodec.encode(pairingCode.data);

                expect(result).equal(pairingCode.code.replace(/\D/g, ""));
            }
        });

        it("decode the data", () => {
            for (const dataCode of MANUAL_PAIRING_DATA_CODES) {
                const result = ManualPairingCodeCodec.decode(dataCode.code);

                expect(result.shortDiscriminator).equal(dataCode.data.shortDiscriminator);
                expect(result.passcode).equal(dataCode.data.passcode);
            }
        });

        it("round-trips short numeric passcodes using canonical manual code encoding", () => {
            const encoded = ManualPairingCodeCodec.encode({
                discriminator: 1234,
                passcode: 123456,
            });

            expect(encoded).length(11);
            const decoded = ManualPairingCodeCodec.decode(encoded);
            expect(decoded.passcode).equal(123456);
        });

        it("round-trips passcode value 1", () => {
            const encoded = ManualPairingCodeCodec.encode({
                discriminator: 1234,
                passcode: 1,
            });

            const decoded = ManualPairingCodeCodec.decode(encoded);
            expect(decoded.passcode).equal(1);
        });
    });

    describe("passcode validation", () => {
        it("rejects encoding an invalid passcode", () => {
            expect(() => ManualPairingCodeCodec.encode({ discriminator: 10, passcode: 12345678 })).throw(
                "Invalid passcode 12345678",
            );
        });

        it("rejects decoding an invalid passcode", () => {
            // 00852607537 carries passcode 12345678
            expect(() => ManualPairingCodeCodec.decode("00852607537")).throw("Invalid passcode 12345678");
        });

        it("decodes an invalid passcode when validation is disabled", () => {
            const decoded = ManualPairingCodeCodec.decode("00852607537", false);
            expect(decoded.passcode).equal(12345678);
        });
    });

    describe("reserved version", () => {
        it("rejects decoding a manual code whose first digit marks a future format", () => {
            expect(() => ManualPairingCodeCodec.decode("80000000000")).throw("Unsupported onboarding payload version");
        });
    });

    describe("VID_PID_PRESENT agrees with the code length", () => {
        it("rejects a 21-digit code whose VID_PID_PRESENT bit is clear", () => {
            // devicediscovery.adoc TC-DD-3.17 step 3.a's own example payload
            expect(() => ManualPairingCodeCodec.decode("349701123365521327696")).throw(
                "A 21-digit manual pairing code must set VID_PID_PRESENT",
            );
        });

        it("rejects an 11-digit code whose VID_PID_PRESENT bit is set", () => {
            expect(() => ManualPairingCodeCodec.decode("74970112334")).throw(
                "An 11-digit manual pairing code must not set VID_PID_PRESENT",
            );
        });

        it("rejects the mismatch even when validation is disabled, since it is structural", () => {
            expect(() => ManualPairingCodeCodec.decode("349701123365521327696", false)).throw(
                "A 21-digit manual pairing code must set VID_PID_PRESENT",
            );
        });

        it("accepts the plan's own 21-digit example", () => {
            const decoded = ManualPairingCodeCodec.decode("749701123365521327694");

            expect(decoded.vendorId).equal(0xfff1);
            expect(decoded.productId).equal(0x8001);
        });
    });

    describe("vendor and product identifier validation", () => {
        it("rejects a product ID of 0 beside a real vendor ID", () => {
            // devicediscovery.adoc TC-DD-3.17 step 7.a's own example payload
            expect(() => ManualPairingCodeCodec.decode("749701123365521000006")).throw(
                "An onboarding payload naming vendor ID 65521 must name a product too",
            );
        });

        it("decodes it when validation is disabled", () => {
            expect(ManualPairingCodeCodec.decode("749701123365521000006", false).productId).equal(undefined);
        });

        it("rejects a product ID the field cannot hold", () => {
            // Five digits reach 99999, so a manual code can name a product ID past 16 bits
            expect(() => ManualPairingCodeCodec.decode("749701123365521655363")).throw(
                UnexpectedDataError,
                "Invalid product ID 65536",
            );
        });

        it("rejects a vendor ID past the last test vendor as an invalid payload", () => {
            // Five digits reach 99999, so a manual code can name a vendor ID past the valid range
            expect(() => ManualPairingCodeCodec.decode("749701123370000327699")).throw(
                UnexpectedDataError,
                "Invalid vendor ID 70000",
            );
            expect(() => ManualPairingCodeCodec.decode("749701123365525327699")).throw(
                UnexpectedDataError,
                "Invalid vendor ID 65525",
            );
        });

        it("decodes an out-of-range vendor ID when validation is disabled", () => {
            expect(ManualPairingCodeCodec.decode("749701123370000327699", false).vendorId).equal(70000);
        });

        it("decodes the last test vendor ID", () => {
            expect(ManualPairingCodeCodec.decode("749701123365524327693").vendorId).equal(0xfff4);
        });
    });

    describe("commissioning flow conditional", () => {
        it("rejects encoding a non-standard flow without VID/PID", () => {
            expect(() =>
                ManualPairingCodeCodec.encode({
                    discriminator: 2976,
                    passcode: 34567890,
                    flowType: CommissioningFlowType.Custom,
                }),
            ).throw("Vendor ID and Product ID are required for non-standard commissioning flows");
        });

        it("rejects encoding a user-intent flow without VID/PID", () => {
            expect(() =>
                ManualPairingCodeCodec.encode({
                    discriminator: 2976,
                    passcode: 34567890,
                    flowType: CommissioningFlowType.UserIntent,
                }),
            ).throw("Vendor ID and Product ID are required for non-standard commissioning flows");
        });

        it("encodes a custom flow with VID/PID as a 21-digit code", () => {
            const encoded = ManualPairingCodeCodec.encode({
                discriminator: 2976,
                passcode: 34567890,
                vendorId: VendorId(9050),
                productId: 65279,
                flowType: CommissioningFlowType.Custom,
            });
            expect(encoded).length(21);
            const decoded = ManualPairingCodeCodec.decode(encoded);
            expect(decoded.vendorId).equal(9050);
            expect(decoded.productId).equal(65279);
        });

        it("encodes a standard flow without VID/PID", () => {
            const encoded = ManualPairingCodeCodec.encode({
                discriminator: 2976,
                passcode: 34567890,
                flowType: CommissioningFlowType.Standard,
            });
            expect(encoded).length(11);
        });
    });
});

describe("isValidPasscode", () => {
    it("accepts the range bounds", () => {
        expect(isValidPasscode(PASSCODE_MIN)).equal(true);
        expect(isValidPasscode(PASSCODE_MAX)).equal(true);
        expect(isValidPasscode(20202021)).equal(true);
    });

    it("rejects out-of-range values", () => {
        expect(isValidPasscode(PASSCODE_MIN - 1)).equal(false);
        expect(isValidPasscode(PASSCODE_MAX + 1)).equal(false);
        expect(isValidPasscode(-1)).equal(false);
    });

    it("rejects non-integers", () => {
        expect(isValidPasscode(1.5)).equal(false);
        expect(isValidPasscode(NaN)).equal(false);
    });

    it("rejects the invalid-passcode list", () => {
        for (const passcode of INVALID_PASSCODES) {
            expect(isValidPasscode(passcode)).equal(false);
        }
    });
});
