/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    TestCert_PAA_FFF1_Cert,
    TestCert_PAA_NoVID_Cert,
    TestCert_WithoutAuthKeyId,
} from "#certificate/ChipPAAuthorities.js";
import { Dac, Paa, Pai } from "#certificate/kinds/AttestationCertificates.js";
import { Certificate, parseMatterFallbackVidPid } from "#certificate/kinds/Certificate.js";
import { DistinguishedName } from "#certificate/kinds/DistinguishedName.js";
import { Icac } from "#certificate/kinds/Icac.js";
import { Noc } from "#certificate/kinds/Noc.js";
import { Rcac } from "#certificate/kinds/Rcac.js";
import { Vvsc } from "#certificate/kinds/Vvsc.js";
import {
    Bytes,
    CertificateError,
    ContextTagged,
    DerBitString,
    DerCodec,
    type DerNode,
    DerTag,
    DerType,
    EcdsaSignature,
    PrivateKey,
    PublicKey,
    StandardCrypto,
    X962,
} from "@matter/general";
import { CaseAuthenticatedTag, FabricId, NodeId, ValidationOutOfBoundsError } from "@matter/types";
import {
    CERTIFICATE_SETS,
    EXTERNAL_TEST_CERTIFICATES,
    TEST_CSR_REQUEST_ASN1,
    TEST_NOC_CERT_CAT_ASN1,
    TEST_PRIVATE_KEY,
    TEST_PUBLIC_KEY,
} from "./TestCertificates.js";

describe("Certificates", () => {
    const crypto = new StandardCrypto();

    before(() => {
        MockTime.reset(767158951000);
    });

    /**
     * These tests make sure that the TLV can be recoded to the same bytes. This mainly verifies that the order
     * of Lists are correctly preserved.
     */
    describe("Recode Tlv", () => {
        Object.entries(CERTIFICATE_SETS).forEach(([key, certs]) => {
            describe(`recodes Tlv for ${key}`, () => {
                it("recode root certificate", () => {
                    const root = Rcac.fromTlv(certs.ROOT.TLV);
                    expect(Bytes.toHex(root.asSignedTlv())).equal(Bytes.toHex(certs.ROOT.TLV));
                });

                if ("ICAC" in certs) {
                    it("recode intermediate certificate", () => {
                        const icac = Icac.fromTlv(certs.ICAC.TLV);
                        expect(Bytes.toHex(icac.asSignedTlv())).equal(Bytes.toHex(certs.ICAC.TLV));
                    });
                }

                it("recode operational certificate", () => {
                    const noc = Noc.fromTlv(certs.NOC.TLV);
                    expect(Bytes.toHex(noc.asSignedTlv())).equal(Bytes.toHex(certs.NOC.TLV));
                });
            });
        });
    });

    /**
     * For all Root certs and some ICAC/NOC we verified ASN1 encoding. This test verifies that the encoding manually,
     * so we can also verify that. For the others the certificate validation below serves the same purpose.
     */
    describe("generates the correct ASN1 bytes", () => {
        Object.entries(CERTIFICATE_SETS).forEach(([key, certs]) => {
            describe(`generates the correct ASN1 bytes for ${key}`, () => {
                if ("ASN1" in certs.ROOT) {
                    it("encode root certificate", () => {
                        const root = Rcac.fromTlv(certs.ROOT.TLV);
                        expect(Bytes.toHex(root.asUnsignedDer())).equal(
                            // @ts-expect-error ASN1 might be absent, but checked above
                            Bytes.toHex(certs.ROOT.ASN1),
                        );
                    });
                }

                if ("ICAC" in certs && "ASN1" in certs.ICAC) {
                    it("encode intermediate certificate", () => {
                        const icac = Icac.fromTlv(certs.ICAC.TLV);
                        expect(Bytes.toHex(icac.asUnsignedDer())).equal(
                            // @ts-expect-error ASN1 might not be in OperationalCertificate.TlvIcac
                            Bytes.toHex(certs.ICAC.ASN1),
                        );
                    });
                }

                if ("ASN1" in certs.NOC) {
                    it("encode operational certificate", () => {
                        const noc = Noc.fromTlv(certs.NOC.TLV);
                        expect(Bytes.toHex(noc.asUnsignedDer())).equal(
                            // @ts-expect-error ASN1 might not be in OperationalCertificate.TlvNoc
                            Bytes.toHex(certs.NOC.ASN1),
                        );
                    });
                }
            });
        });
    });

    /**
     * Parse ASN.1 certificates, convert to TLV, and verify they match the expected TLV.
     * This tests the round-trip: TLV → ASN.1 → TLV
     */
    describe("parses ASN.1 certificates to TLV", () => {
        Object.entries(CERTIFICATE_SETS).forEach(([key, certs]) => {
            describe(`parses ASN.1 for ${key}`, () => {
                it("parse root certificate from ASN.1", async () => {
                    // Load from TLV, convert to ASN.1, parse back, and verify
                    const rootFromTlv = Rcac.fromTlv(certs.ROOT.TLV);
                    const rootFromAsn1 = Rcac.fromAsn1(rootFromTlv.asSignedDer());
                    // issuerDer/subjectDer/tbsDer/encoding are only present on ASN.1-parsed certs, strip for structural equality
                    const {
                        issuerDer: _i,
                        subjectDer: _s,
                        tbsDer: _t,
                        encoding: _e,
                        ...asn1Cert
                    } = rootFromAsn1.cert as any;
                    expect(asn1Cert).to.deep.equal(rootFromTlv.cert);
                    if ("ASN1" in certs.ROOT) {
                        expect(Bytes.toHex(rootFromTlv.asUnsignedDer())).to.equal(Bytes.toHex(certs.ROOT.ASN1));
                    }
                    const tlvEncoded = rootFromAsn1.asSignedTlv();
                    expect(Bytes.toHex(tlvEncoded)).equal(Bytes.toHex(certs.ROOT.TLV));

                    await rootFromTlv.verify(crypto);
                });

                if ("ICAC" in certs) {
                    it("parse intermediate certificate from ASN.1", async () => {
                        const icacFromTlv = Icac.fromTlv(certs.ICAC.TLV);
                        const icacFromAsn1 = Icac.fromAsn1(icacFromTlv.asSignedDer());
                        const {
                            issuerDer: _i,
                            subjectDer: _s,
                            tbsDer: _t,
                            encoding: _e,
                            ...asn1Cert
                        } = icacFromAsn1.cert as any;
                        expect(asn1Cert).to.deep.equal(icacFromTlv.cert);
                        const tlvEncoded = icacFromAsn1.asSignedTlv();
                        expect(Bytes.toHex(tlvEncoded)).equal(Bytes.toHex(certs.ICAC.TLV));

                        const rootFromTlv = Rcac.fromTlv(certs.ROOT.TLV);
                        await icacFromAsn1.verify(crypto, rootFromTlv);
                    });
                }

                it("parse operational certificate from ASN.1", async () => {
                    const nocFromTlv = Noc.fromTlv(certs.NOC.TLV);
                    const nocFromAsn1 = Noc.fromAsn1(nocFromTlv.asSignedDer());
                    const {
                        issuerDer: _i,
                        subjectDer: _s,
                        tbsDer: _t,
                        encoding: _e,
                        ...asn1Cert
                    } = nocFromAsn1.cert as any;
                    expect(asn1Cert).to.deep.equal(nocFromTlv.cert);
                    if ("ASN1" in certs.NOC) {
                        expect(Bytes.toHex(nocFromTlv.asUnsignedDer())).to.equal(Bytes.toHex(certs.NOC.ASN1));
                    }
                    const tlvEncoded = nocFromAsn1.asSignedTlv();
                    expect(Bytes.toHex(tlvEncoded)).equal(Bytes.toHex(certs.NOC.TLV));

                    const rootFromTlv = Rcac.fromTlv(certs.ROOT.TLV);
                    const icaFromTlv = "ICAC" in certs ? Icac.fromTlv(certs.ICAC.TLV) : undefined;
                    await nocFromAsn1.verify(crypto, rootFromTlv, icaFromTlv);
                });
            });
        });
    });

    /**
     * Parse external ASN.1 certificates provided by the user.
     * These are real-world certificates to validate ASN.1 parsing works with externally generated certs.
     */
    describe("parses external ASN.1 certificates", () => {
        it("parse and regenerate external RCAC certificate", () => {
            const rcac = Rcac.fromAsn1(EXTERNAL_TEST_CERTIFICATES.RCAC_ASN1);

            // Verify we got valid data
            expect(rcac.cert.subject.rcacId).to.not.be.undefined;
            expect(rcac.cert.extensions.basicConstraints.isCa).to.be.true;
            expect(rcac.isSigned).to.be.true;

            const asn1 = rcac.asSignedDer();

            expect(Bytes.toHex(asn1)).to.equal(Bytes.toHex(EXTERNAL_TEST_CERTIFICATES.RCAC_ASN1));
        });

        it("parse and regenerate external ICAC certificate", async () => {
            const icac = Icac.fromAsn1(EXTERNAL_TEST_CERTIFICATES.ICAC_ASN1);

            // Verify we got valid data
            expect(icac.cert.subject.icacId).to.not.be.undefined;
            expect(icac.cert.extensions.basicConstraints.isCa).to.be.true;
            expect(icac.isSigned).to.be.true;

            const asn1 = icac.asSignedDer();
            expect(Bytes.toHex(asn1)).to.equal(Bytes.toHex(EXTERNAL_TEST_CERTIFICATES.ICAC_ASN1));
        });

        it("parse and regenerate external NOC certificate", async () => {
            const noc = Noc.fromAsn1(EXTERNAL_TEST_CERTIFICATES.NOC_ASN1);

            // Verify we got valid data
            expect(noc.cert.subject.nodeId).to.not.be.undefined;
            expect(noc.cert.subject.fabricId).to.not.be.undefined;
            expect(noc.cert.extensions.basicConstraints.isCa).to.be.false;
            expect(noc.isSigned).to.be.true;

            const asn1 = noc.asSignedDer();
            expect(Bytes.toHex(asn1)).to.equal(Bytes.toHex(EXTERNAL_TEST_CERTIFICATES.NOC_ASN1));
        });

        it("external certificates form a valid chain", async () => {
            const rcac = Rcac.fromAsn1(EXTERNAL_TEST_CERTIFICATES.RCAC_ASN1);
            const icac = Icac.fromAsn1(EXTERNAL_TEST_CERTIFICATES.ICAC_ASN1);
            const noc = Noc.fromAsn1(EXTERNAL_TEST_CERTIFICATES.NOC_ASN1);

            // Verify the chain references are correct
            expect(icac.cert.issuer.rcacId).to.equal(rcac.cert.subject.rcacId);
            expect(noc.cert.issuer.icacId).to.equal(icac.cert.subject.icacId);

            expect(rcac.cert.extensions.authorityKeyIdentifier).to.deep.equal(
                rcac.cert.extensions.subjectKeyIdentifier,
            );
            expect(icac.cert.extensions.authorityKeyIdentifier).to.deep.equal(
                rcac.cert.extensions.subjectKeyIdentifier,
            );
            expect(noc.cert.extensions.authorityKeyIdentifier).to.deep.equal(icac.cert.extensions.subjectKeyIdentifier);

            await rcac.verify(crypto);
            await icac.verify(crypto, rcac);
            await noc.verify(crypto, rcac, icac);
        });
    });

    describe("extensions we do not interpret", () => {
        /** Re-encode a decoded node tree, so a spliced-in extension gets correct container lengths. */
        function reencode(node: DerNode): Bytes {
            if (node._elements === undefined) {
                const bytes =
                    node._tag === DerType.BitString
                        ? Bytes.concat(Uint8Array.of(node._padding ?? 0), node._bytes)
                        : node._bytes;
                return DerCodec.encode({ _tag: node._tag, _bytes: bytes });
            }
            return DerCodec.encode({
                _tag: node._tag,
                _bytes: Bytes.concat(...node._elements.map(reencode)),
            });
        }

        /** Append `extension` to the certificate's extension list. */
        function withExtension(asn1: Bytes, extension: DerNode) {
            const cert = DerCodec.decode(asn1);
            const tbs = cert._elements![0];
            // Extensions sit in the certificate's [3] EXPLICIT constructed tag
            const extensionsTag = tbs._elements!.find(element => element._tag === 0xa3)!;
            extensionsTag._elements![0]._elements!.push(extension);
            return reencode(cert);
        }

        it("rejects a certificate whose recognized extension has no value octet string", () => {
            // basicConstraints (2.5.29.19) marked critical but carrying no value
            const valuelessExtension = DerCodec.decode(
                DerCodec.encode({
                    oid: { _tag: DerType.ObjectIdentifier as number, _bytes: Bytes.fromHex("551d13") },
                    critical: { _tag: DerType.Boolean as number, _bytes: Bytes.fromHex("ff") },
                }),
            );

            expect(() => Rcac.fromAsn1(withExtension(EXTERNAL_TEST_CERTIFICATES.RCAC_ASN1, valuelessExtension))).throws(
                CertificateError,
                /missing its value octet string/,
            );
        });

        it("parses a certificate whose unrecognized extension holds bytes that are not DER", () => {
            // OID 2.5.29.99 is not one we read, and 0xff is not a valid DER tag
            const opaqueExtension = DerCodec.decode(
                DerCodec.encode({
                    oid: { _tag: DerType.ObjectIdentifier as number, _bytes: Bytes.fromHex("551d63") },
                    value: { _tag: DerType.OctetString as number, _bytes: Bytes.fromHex("ffffff") },
                }),
            );

            const rcac = Rcac.fromAsn1(withExtension(EXTERNAL_TEST_CERTIFICATES.RCAC_ASN1, opaqueExtension));

            expect(rcac.cert.subject.rcacId).to.not.be.undefined;
            expect(rcac.cert.extensions.basicConstraints.isCa).to.be.true;
        });
    });

    describe("parses VendorID/ProductID encoded via the fallback method (spec 6.2.2.2)", () => {
        // Real Nuki DAC/PAI: VID/PID are embedded in the commonName ("Mvid:135D Mpid:00A1")
        // rather than the Matter-specific OIDs. Captured from a live commissioning attempt.
        const NUKI_DAC_ASN1 = Bytes.fromHex(
            "308201c130820167a003020102020e03ff135d00a1001b000802d19da9300a06082a8648ce3d040302303431323030060355040313294b7564656c736b69204d61747465722050414920666f72204e756b69204d7669643a313335442030313020170d3236303532323039313332365a180f39393939313233313233353935395a302f312d302b060355040313244d7669643a31333544204d7069643a3030413120303031623030303830326431396461393059301306072a8648ce3d020106082a8648ce3d0301070342000494f0ff20d3df40660f59e3838a97b26188d6004db8f670b6ff7b1f1b952cfcb63516bbc379204ec542fdaf5809360b28c76d1b2b30862a6dafaf0454b301921ea360305e300e0603551d0f0101ff040403020780300c0603551d130101ff04023000301d0603551d0e041604140ac17a032b81fd47c00388872acae54850b231c3301f0603551d2304183016801448fd5991116b0a91759346351ea4728e51fb7c39300a06082a8648ce3d0403020348003045022012e4f811b5b2d14feeb86c28ba744895e5bd1925506a4f9bdb130b4366b3f45a022100f4b82b41df0b14aeea9eaa1ef95439ac75d687199c53e6369da8cf9047f36e51",
        );
        const NUKI_PAI_ASN1 = Bytes.fromHex(
            "308201b83082015da003020102020e02ff135d000001897333e3210001300a06082a8648ce3d0403023021311f301d060355040313164b7564656c736b69204d617474657220504141203031301e170d3233303732303132303834375a170d3238303732303132303834375a303431323030060355040313294b7564656c736b69204d61747465722050414920666f72204e756b69204d7669643a313335442030313059301306072a8648ce3d020106082a8648ce3d0301070342000455687c57f5c97097b23945b5fbd3578b53038cfae793a098771e7f88337fe694e26b441f75939e574b21126fc4c947c29658fe1cb085c2c4b2b2a92cb728c073a3663064300e0603551d0f0101ff04040302010630120603551d130101ff040830060101ff020100301d0603551d0e0416041448fd5991116b0a91759346351ea4728e51fb7c39301f0603551d23041830168014a607c3607b7150e3622ab0ba889e6cbc3fc552f9300a06082a8648ce3d0403020349003046022100caef1def29bf5069f1ae3928f3cab0ba88171f65bb5ee98fdf549f0e1ec5cb5b022100897030f94de3efcb5ff0b1ceb6a755edc811a9559f3048d129fc26c61462d631",
        );

        it("parses fallback VendorID and ProductID from a DAC commonName", () => {
            const dac = Dac.fromAsn1(NUKI_DAC_ASN1);

            expect(dac.cert.subject.vendorId).to.equal(0x135d);
            expect(dac.cert.subject.productId).to.equal(0x00a1);
        });

        it("returns the RDN list of a DAC subject and issuer", () => {
            const dac = Dac.fromAsn1(NUKI_DAC_ASN1);

            expect(DistinguishedName.rdnsOf(dac.cert.subject)?.map(({ type }) => type)).deep.equals(["commonNamePs"]);
            expect(DistinguishedName.rdnsOf(dac.cert.issuer)?.map(({ type }) => type)).deep.equals(["commonNamePs"]);
        });

        it("parses fallback VendorID from a PAI commonName", () => {
            const pai = Pai.fromAsn1(NUKI_PAI_ASN1);

            expect(pai.cert.subject.vendorId).to.equal(0x135d);
        });

        it("parses fallback VendorID from a DAC issuer commonName", () => {
            const dac = Dac.fromAsn1(NUKI_DAC_ASN1);

            expect(dac.cert.issuer.vendorId).to.equal(0x135d);
            expect(dac.cert.issuer.productId).to.be.undefined;
        });

        // Matter-specific VID/PID OID arc 1.3.6.1.4.1.37244.2.* (spec appendix E), with the DER
        // OBJECT IDENTIFIER tag (0x06) and length (0x0a) prefixed to avoid a coincidental match.
        const MATTER_ATT_CERT_OID_BASE = "060a2b0601040182a27c02";

        it("re-encodes a fallback DAC without injecting Matter VID/PID OIDs", () => {
            const dac = Dac.fromAsn1(NUKI_DAC_ASN1);

            const reEncoded = Bytes.toHex(dac.asSignedDer());
            expect(reEncoded).to.not.contain(MATTER_ATT_CERT_OID_BASE);

            const reParsed = Dac.fromAsn1(Bytes.fromHex(reEncoded));
            expect(reParsed.cert.subject.vendorId).to.equal(0x135d);
            expect(reParsed.cert.subject.productId).to.equal(0x00a1);
        });

        it("re-encodes a fallback PAI without injecting Matter VID/PID OIDs", () => {
            const pai = Pai.fromAsn1(NUKI_PAI_ASN1);

            const reEncoded = Bytes.toHex(pai.asSignedDer());
            expect(reEncoded).to.not.contain(MATTER_ATT_CERT_OID_BASE);

            const reParsed = Pai.fromAsn1(Bytes.fromHex(reEncoded));
            expect(reParsed.cert.subject.vendorId).to.equal(0x135d);
        });
    });

    describe("parseMatterFallbackVidPid", () => {
        it("returns undefined when the prefix is absent", () => {
            expect(parseMatterFallbackVidPid("Matter Test Cert", "Mvid:")).to.be.undefined;
        });

        // Valid examples from spec 6.2.2.2.1, all claiming VendorID 0xFFF1 and ProductID 0x00B1
        it("parses the spec's valid encodings (VID 0xFFF1, PID 0x00B1)", () => {
            for (const cn of [
                "ACME Matter Devel DAC 5CDA9899 Mvid:FFF1 Mpid:00B1",
                "ACME Matter Devel DAC 5CDA9899 Mpid:00B1 Mvid:FFF1", // order irrelevant
                "Mpid:00B1,ACME Matter Devel DAC 5CDA9899,Mvid:FFF1", // separators irrelevant
                "ACME Matter Devel DAC 5CDA9899 Mvid:FFF1Mpid:00B1", // adjacent
                "Mvid:FFF1ACME Matter Devel DAC 5CDAMpid:00B19899", // trailing hex ignored (consume exactly 4)
            ]) {
                expect(parseMatterFallbackVidPid(cn, "Mvid:")).to.equal(0xfff1);
                expect(parseMatterFallbackVidPid(cn, "Mpid:")).to.equal(0x00b1);
            }
        });

        it("uses the leftmost correctly-encoded match", () => {
            // Spec 6.2.2.2.1: PID 0xFE67 — earlier Mpid: prefixes are not valid encodings
            expect(parseMatterFallbackVidPid("Mpid:Mvid:FFF1 Mpid:12cd Matter Test Mpid:FE67", "Mpid:")).to.equal(
                0xfe67,
            );
        });

        // Invalid examples from spec 6.2.2.2.1: prefix present but no correctly-encoded value
        it("throws on the spec's malformed encodings", () => {
            expect(() => parseMatterFallbackVidPid("DAC Mvid:FF1 Mpid:00B1", "Mvid:")).to.throw(CertificateError); // 3 digits
            expect(() => parseMatterFallbackVidPid("DAC Mvid:fff1 Mpid:00B1", "Mvid:")).to.throw(CertificateError); // lowercase
            expect(() => parseMatterFallbackVidPid("DAC Mvid:FFF1 Mpid:B1", "Mpid:")).to.throw(CertificateError); // 2 digits
            expect(() => parseMatterFallbackVidPid("DAC Mpid: Mvid:FFF1", "Mpid:")).to.throw(CertificateError); // prefix only
        });
    });

    /**
     * We verify all certificates which also verifies them cryptographically.
     */
    describe("verifies certificates", () => {
        Object.entries(CERTIFICATE_SETS).forEach(([key, certs]) => {
            describe(`verify certificates for ${key}`, () => {
                it("verify root certificate", async () => {
                    const root = Rcac.fromTlv(certs.ROOT.TLV);
                    await root.verify(crypto);
                });

                if ("ICAC" in certs) {
                    it("verify intermediate certificate via ROOT", async () => {
                        const root = Rcac.fromTlv(certs.ROOT.TLV);
                        const icac = Icac.fromTlv(certs.ICAC.TLV);
                        await icac.verify(crypto, root);
                    });

                    it("verify operational certificate via ICAC and ROOT", async () => {
                        const root = Rcac.fromTlv(certs.ROOT.TLV);
                        const icac = Icac.fromTlv(certs.ICAC.TLV);
                        const noc = Noc.fromTlv(certs.NOC.TLV);
                        await noc.verify(crypto, root, icac);
                    });

                    it("verify operational certificate via ICAC and ROOT with fabricId in root matching", async () => {
                        let root = Rcac.fromTlv(certs.ROOT.TLV);
                        let icac = Icac.fromTlv(certs.ICAC.TLV);
                        const noc = Noc.fromTlv(certs.NOC.TLV);
                        root = new Rcac({
                            ...root.cert,
                            subject: { ...root.cert.subject, fabricId: noc.cert.subject.fabricId },
                        });
                        icac = new Icac({ ...icac.cert, subject: { ...icac.cert.subject, fabricId: undefined } });
                        await noc.verify(crypto, root, icac);
                    });

                    it("verify operational certificate via ICAC and ROOT with fabricId in ica matching", async () => {
                        let root = Rcac.fromTlv(certs.ROOT.TLV);
                        let icac = Icac.fromTlv(certs.ICAC.TLV);
                        const noc = Noc.fromTlv(certs.NOC.TLV);
                        root = new Rcac({ ...root.cert, subject: { ...root.cert.subject, fabricId: undefined } });
                        icac = new Icac({
                            ...icac.cert,
                            subject: { ...icac.cert.subject, fabricId: noc.cert.subject.fabricId },
                        });
                        await noc.verify(crypto, root, icac);
                    });

                    it("verify operational certificate via ICAC and ROOT with fabricId in all matching", async () => {
                        let root = Rcac.fromTlv(certs.ROOT.TLV);
                        let icac = Icac.fromTlv(certs.ICAC.TLV);
                        const noc = Noc.fromTlv(certs.NOC.TLV);
                        root = new Rcac({
                            ...root.cert,
                            subject: { ...root.cert.subject, fabricId: noc.cert.subject.fabricId },
                        });
                        icac = new Icac({
                            ...icac.cert,
                            subject: { ...icac.cert.subject, fabricId: noc.cert.subject.fabricId },
                        });
                        await noc.verify(crypto, root, icac);
                    });

                    it("verify operational certificate via ICAC and ROOT with fabricId in root not matching", async () => {
                        let root = Rcac.fromTlv(certs.ROOT.TLV);
                        let icac = Icac.fromTlv(certs.ICAC.TLV);
                        const noc = Noc.fromTlv(certs.NOC.TLV);
                        const otherFabricId = FabricId(noc.cert.subject.fabricId + 1n);
                        root = new Rcac({ ...root.cert, subject: { ...root.cert.subject, fabricId: otherFabricId } });
                        icac = new Icac({ ...icac.cert, subject: { ...icac.cert.subject, fabricId: undefined } });
                        await expect(noc.verify(crypto, root, icac)).to.be.rejectedWith(
                            CertificateError,
                            `FabricId in NoC certificate does not match the fabricId in the parent certificate. "${otherFabricId.toString()}" !== "${noc.cert.subject.fabricId.toString()}"`,
                        );
                    });

                    it("verify operational certificate via ICAC and ROOT with fabricId in ica not matching", async () => {
                        let root = Rcac.fromTlv(certs.ROOT.TLV);
                        let icac = Icac.fromTlv(certs.ICAC.TLV);
                        const noc = Noc.fromTlv(certs.NOC.TLV);
                        root = new Rcac({ ...root.cert, subject: { ...root.cert.subject, fabricId: undefined } });
                        const otherFabricId = FabricId(noc.cert.subject.fabricId + 1n);
                        icac = new Icac({ ...icac.cert, subject: { ...icac.cert.subject, fabricId: otherFabricId } });
                        await expect(noc.verify(crypto, root, icac)).to.be.rejectedWith(
                            CertificateError,
                            `FabricId in NoC certificate does not match the fabricId in the parent certificate. "${otherFabricId.toString()}" !== "${noc.cert.subject.fabricId.toString()}"`,
                        );
                    });
                } else {
                    it("verify operational certificate via ROOT only", async () => {
                        const root = Rcac.fromTlv(certs.ROOT.TLV);
                        const noc = Noc.fromTlv(certs.NOC.TLV);
                        await noc.verify(crypto, root);
                    });
                }
            });
        });
    });

    describe("special Noc encoding cases", () => {
        it("validates TLV order preserve", () => {
            const NOC_JSON = {
                serialNumber: Bytes.fromHex("01"),
                signatureAlgorithm: 1,
                issuer: { rcacId: 0 },
                notBefore: 734738627,
                notAfter: 1081634627,
                subject: {
                    caseAuthenticatedTags: [CaseAuthenticatedTag(305419896), CaseAuthenticatedTag(1450709556)],
                    fabricId: FabricId(1),
                    nodeId: NodeId(BigInt("9544138254462263483")),
                },
                publicKeyAlgorithm: 1,
                ellipticCurveIdentifier: 1,
                ellipticCurvePublicKey: Bytes.fromHex(
                    "047a13da11a960c91abdbe002c6f969f03b88f7f5c58f36f6755c6dce7e1ddd460ab4b2df33f8ed1da1ff5ebf21c3a293c3251241c445b208a22bea0abec369740",
                ),
                extensions: {
                    basicConstraints: { isCa: false },
                    keyUsage: {
                        digitalSignature: true,
                        nonRepudiation: false,
                        keyEncipherment: false,
                        dataEncipherment: false,
                        keyAgreement: false,
                        keyCertSign: false,
                        cRLSign: false,
                        encipherOnly: false,
                        decipherOnly: false,
                    },
                    extendedKeyUsage: [2, 1],
                    subjectKeyIdentifier: Bytes.fromHex("50a7b210085872f47492e9442ccb2bfec82097da"),
                    authorityKeyIdentifier: Bytes.fromHex("9f833bc968b9c7ce347b1d10f046ebda0aeb0b3e"),
                },
                signature: Bytes.fromHex(
                    "3fcd56cf81d769100934b32f6a8b07afddfbf6c32f01e97385f251b8c71bc631a876c56fac76dd3c81449b71a0a450d28d9eaf314ccd3a166b61cddd965829f1",
                ),
            };
            const NOC_ASN1 = new Noc(NOC_JSON).asUnsignedDer();
            const NOC_TLV = new Noc(NOC_JSON).asSignedTlv();

            const unTlv = Noc.fromTlv(NOC_TLV);
            const unAsn1 = unTlv.asUnsignedDer();

            expect(unTlv.cert).to.deep.equal(NOC_JSON);
            expect(Object.keys(unTlv.cert.subject)).to.deep.equal(Object.keys(NOC_JSON.subject));
            expect(Bytes.toHex(unAsn1)).to.deep.equal(Bytes.toHex(NOC_ASN1));
        });

        it("generates the correct ASN1 bytes with three different CASE Authenticated Tags", () => {
            const TEST_NOC_CERT_TLV = Noc.fromTlv(CERTIFICATE_SETS["General Test Certificates"].NOC.TLV).cert;
            const nocWithCat = {
                ...TEST_NOC_CERT_TLV,
                subject: {
                    ...TEST_NOC_CERT_TLV.subject,
                    caseAuthenticatedTags: [
                        CaseAuthenticatedTag(0x12345678),
                        CaseAuthenticatedTag(0x56789012),
                        CaseAuthenticatedTag(0x90123456),
                    ],
                },
            };
            const result = new Noc(nocWithCat).asUnsignedDer();

            expect(Bytes.toHex(result)).equal(Bytes.toHex(TEST_NOC_CERT_CAT_ASN1));
        });

        it("throws error if more then 3 tags are provided", () => {
            const TEST_NOC_CERT_TLV = Noc.fromTlv(CERTIFICATE_SETS["General Test Certificates"].NOC.TLV).cert;
            const nocWithCat = {
                ...TEST_NOC_CERT_TLV,
                subject: {
                    ...TEST_NOC_CERT_TLV.subject,
                    caseAuthenticatedTags: [
                        CaseAuthenticatedTag(0x12345678),
                        CaseAuthenticatedTag(0x56789012),
                        CaseAuthenticatedTag(0x90123456),
                        CaseAuthenticatedTag(0x12345678),
                    ],
                },
            };
            expect(() => new Noc(nocWithCat).asUnsignedDer()).to.throw(
                ValidationOutOfBoundsError,
                "Too many CaseAuthenticatedTags (4).",
            );
        });

        it("throws error if tags contain duplicate identifier values", () => {
            const TEST_NOC_CERT_TLV = Noc.fromTlv(CERTIFICATE_SETS["General Test Certificates"].NOC.TLV).cert;
            const nocWithCat = {
                ...TEST_NOC_CERT_TLV,
                subject: {
                    ...TEST_NOC_CERT_TLV.subject,
                    caseAuthenticatedTags: [
                        CaseAuthenticatedTag(0x12345678),
                        CaseAuthenticatedTag(0x56789012),
                        CaseAuthenticatedTag(0x12341234),
                    ],
                },
            };
            expect(() => new Noc(nocWithCat).asUnsignedDer()).to.throw(
                ValidationOutOfBoundsError,
                "CASEAuthenticatedTags field contains duplicate identifier values.",
            );
        });
    });

    describe("decodeicacificate", () => {
        it("decodes a correct ICAC cert", () => {
            const specsicacTlv = Icac.fromTlv(CERTIFICATE_SETS["Matter 1.2 Specification Certificates"].ICAC.TLV).cert;
            expect(specsicacTlv).deep.equal({
                serialNumber: new Uint8Array([45, 180, 68, 133, 86, 65, 174, 223]),
                signatureAlgorithm: 1,
                issuer: { rcacId: BigInt("14612714909889200129") },
                notBefore: 656087023,
                notAfter: 1287239022,
                subject: { icacId: BigInt("14612714909889200131") },
                publicKeyAlgorithm: 1,
                ellipticCurveIdentifier: 1,
                ellipticCurvePublicKey: new Uint8Array([
                    4, 197, 208, 134, 27, 184, 249, 12, 64, 92, 18, 49, 78, 76, 94, 190, 234, 147, 159, 114, 119, 75,
                    204, 51, 35, 158, 47, 89, 246, 244, 106, 248, 220, 125, 70, 130, 160, 227, 204, 198, 70, 230, 223,
                    41, 234, 134, 191, 86, 42, 231, 32, 168, 152, 51, 125, 56, 63, 50, 192, 160, 158, 65, 96, 25, 234,
                ]),
                extensions: {
                    basicConstraints: { isCa: true },
                    keyUsage: {
                        cRLSign: true,
                        dataEncipherment: false,
                        decipherOnly: false,
                        digitalSignature: false,
                        encipherOnly: false,
                        keyAgreement: false,
                        keyCertSign: true,
                        keyEncipherment: false,
                        nonRepudiation: false,
                    },
                    subjectKeyIdentifier: new Uint8Array([
                        83, 82, 215, 5, 158, 156, 21, 165, 8, 144, 104, 98, 134, 72, 1, 162, 159, 31, 65, 211,
                    ]),
                    authorityKeyIdentifier: new Uint8Array([
                        19, 175, 129, 171, 55, 55, 75, 46, 210, 169, 100, 155, 18, 183, 163, 164, 40, 126, 21, 29,
                    ]),
                },
                signature: new Uint8Array([
                    132, 26, 6, 212, 59, 94, 159, 236, 210, 78, 135, 177, 36, 78, 181, 28, 106, 44, 242, 13, 155, 94,
                    107, 160, 127, 17, 230, 0, 47, 126, 12, 163, 78, 50, 166, 2, 195, 96, 157, 0, 146, 211, 72, 189,
                    189, 25, 138, 17, 70, 70, 189, 65, 207, 16, 55, 131, 100, 26, 226, 94, 63, 35, 253, 38,
                ]),
            });
        });
    });

    describe("createCertificateSigningRequest", () => {
        it("generates a valid CSR", async () => {
            const result = await Certificate.createCertificateSigningRequest(
                crypto,
                PrivateKey(TEST_PRIVATE_KEY, { publicKey: TEST_PUBLIC_KEY }),
            );

            const derNode = DerCodec.decode(result);
            expect(derNode._elements?.length).equal(3);
            const [requestNode, signatureAlgorithmNode, signatureNode] = derNode._elements as DerNode[];
            expect(DerCodec.encode(signatureAlgorithmNode)).deep.equal(DerCodec.encode(X962.EcdsaWithSHA256));
            const requestBytes = DerCodec.encode(requestNode);
            expect(requestBytes).deep.equal(TEST_CSR_REQUEST_ASN1);
            await crypto.verifyEcdsa(
                PublicKey(TEST_PUBLIC_KEY),
                DerCodec.encode(requestNode),
                new EcdsaSignature(signatureNode._bytes, "der"),
            );
        });
    });

    describe("Paa.fromAsn1", () => {
        it("parses PAA certificate without VID from ASN.1", () => {
            const paa = Paa.fromAsn1(TestCert_PAA_NoVID_Cert);

            expect(paa.cert).to.exist;
            expect(paa.cert.subject.commonName).to.equal("Matter Test PAA");
            expect(Bytes.toHex(paa.cert.extensions.subjectKeyIdentifier).toUpperCase()).to.equal(
                "785CE705B86B8F4E6FC793AA60CB43EA696882D5",
            );
        });

        it("parses PAA certificate with VID from ASN.1", () => {
            const paa = Paa.fromAsn1(TestCert_PAA_FFF1_Cert);

            expect(paa.cert).to.exist;
            expect(paa.cert.subject.commonName).to.equal("Matter Test PAA");
            expect(paa.cert.subject.vendorId).to.equal(0xfff1);
            expect(Bytes.toHex(paa.cert.extensions.subjectKeyIdentifier).toUpperCase()).to.equal(
                "6AFD22771F511FECBF1641976710DCDC31A1717E",
            );
        });

        it("parses PAA certificate without AuthorityKeyIdentifier with VID from ASN.1", () => {
            const paa = Paa.fromAsn1(TestCert_WithoutAuthKeyId);

            expect(paa.cert).to.exist;
            expect(paa.cert.subject.commonName).to.equal("Kwikset Matter Test PAA");
            expect(paa.cert.subject.vendorId).to.equal(5153);
            expect(Bytes.toHex(paa.cert.extensions.subjectKeyIdentifier).toUpperCase()).to.equal(
                "62B177DEFD5A9CC35D9190A0E0F5F4E9ECE84BE1",
            );
        });
    });

    describe("operational cert decode size limits (§6.1.3)", () => {
        it("rejects a Matter-TLV operational cert larger than 400 bytes", () => {
            const oversized = new Uint8Array(401);
            expect(() => Noc.fromTlv(oversized)).throw(/400/);
            expect(() => Rcac.fromTlv(oversized)).throw(/400/);
            expect(() => Icac.fromTlv(oversized)).throw(/400/);
            expect(() => Vvsc.fromTlv(oversized)).throw(/400/);
        });

        it("rejects a DER operational certificate larger than 600 bytes before parsing", () => {
            const oversized = new Uint8Array(601);
            expect(() => Noc.fromAsn1(oversized)).throw(/600/);
            expect(() => Rcac.fromAsn1(oversized)).throw(/600/);
            expect(() => Icac.fromAsn1(oversized)).throw(/600/);
        });

        it("rejects a DER attestation certificate larger than the PQC limit before parsing", () => {
            const oversized = new Uint8Array(10241);
            expect(() => Paa.fromAsn1(oversized)).throw(/10240/);
            expect(() => Pai.fromAsn1(oversized)).throw(/10240/);
            expect(() => Dac.fromAsn1(oversized)).throw(/10240/);
        });
    });

    describe("getPublicKeyFromCsr", () => {
        it("get the public key from the CSR", async () => {
            const csr = await Certificate.createCertificateSigningRequest(
                crypto,
                PrivateKey(TEST_PRIVATE_KEY, { publicKey: TEST_PUBLIC_KEY }),
            );

            const result = await Certificate.getPublicKeyFromCsr(crypto, csr);

            expect(result).deep.equal(TEST_PUBLIC_KEY);
        });

        it("get the public key from a CSR with an empty subject", async () => {
            const key = PrivateKey(TEST_PRIVATE_KEY, { publicKey: TEST_PUBLIC_KEY });
            const request = {
                version: 0,
                subject: {},
                publicKey: X962.PublicKeyEcPrime256v1(key.publicKey),
                endSignedBytes: ContextTagged(0),
            };
            const csr = DerCodec.encode({
                request,
                signAlgorithm: X962.EcdsaWithSHA256,
                signature: DerBitString((await crypto.signEcdsa(key, DerCodec.encode(request))).der),
            });

            const result = await Certificate.getPublicKeyFromCsr(crypto, csr);

            expect(result).deep.equal(TEST_PUBLIC_KEY);
        });

        it("declines a CSR with a non-SEQUENCE subject", async () => {
            const key = PrivateKey(TEST_PRIVATE_KEY, { publicKey: TEST_PUBLIC_KEY });
            const request = {
                version: 0,
                // Constructed SET instead of a SEQUENCE — has _elements but is not a valid RDNSequence
                subject: { _tag: DerTag.Set, _bytes: new Uint8Array(0) },
                publicKey: X962.PublicKeyEcPrime256v1(key.publicKey),
                endSignedBytes: ContextTagged(0),
            };
            const csr = DerCodec.encode({
                request,
                signAlgorithm: X962.EcdsaWithSHA256,
                signature: DerBitString((await crypto.signEcdsa(key, DerCodec.encode(request))).der),
            });

            await expect(Certificate.getPublicKeyFromCsr(crypto, csr)).to.be.rejectedWith(
                CertificateError,
                "Missing subject in CSR data",
            );
        });
    });
});
