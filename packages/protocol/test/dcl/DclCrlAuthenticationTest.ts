/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Paa } from "#certificate/kinds/AttestationCertificates.js";
import { jsToMatterDate, ProductId_Matter, VendorId_Matter } from "#certificate/kinds/definitions/asn.js";
import { DclCertificateService } from "#dcl/DclCertificateService.js";
import {
    Bytes,
    ContextTagged,
    Crypto,
    DerCodec,
    DerObject,
    DerError,
    DerType,
    Environment,
    LogLevel,
    MlDsa,
    MockFetch,
    MockStorageService,
    type PrivateKey,
    StandardCrypto,
    StorageService,
    Time,
    X509,
    X520,
    X962,
} from "@matter/general";
import { Specification } from "@matter/model";
import { VendorId } from "@matter/types";
import { buildSignedTestCrl, captureLogs, pemEncode, type TestCrlSigner } from "../certificate/TestHelpers.js";

const crypto = new StandardCrypto();
const REVOKED = "01AB";
const OTHER_REVOKED = "02CD";
const DAY_MS = 86_400_000;
const VENDOR_ID_OID = "2b0601040182a27c0201";

/** A generated certificate with its key, in the forms the tests need. */
interface Issued {
    der: Bytes;
    key: PrivateKey;
    skid: Bytes;
    name: string;
    ids: { vendorId?: number; productId?: number; vendorIdText?: string };
    crlSigner: TestCrlSigner;
}

function nameOf(commonName: string, ids: { vendorId?: number; productId?: number; vendorIdText?: string } = {}) {
    return {
        commonName: X520.CommonName(commonName),
        ...(ids.vendorId === undefined ? {} : { vendorId: VendorId_Matter(VendorId(ids.vendorId)) }),
        ...(ids.vendorIdText === undefined
            ? {}
            : { vendorId: [DerObject(VENDOR_ID_OID, { value: ids.vendorIdText })] }),
        ...(ids.productId === undefined ? {} : { productId: ProductId_Matter(ids.productId) }),
    };
}

/**
 * Issue an EC certificate.  Without `issuer` it is self-signed; `authorityKeyIdentifier: false` omits the AKID, which
 * a PAA and a PAA-delegated CRL signer may do.
 */
async function issue(
    name: string,
    options: {
        issuer?: Issued;
        ca: boolean;
        authorityKeyIdentifier?: boolean;
        /** Reuse a key, for a re-issued certificate */
        key?: PrivateKey;
        /** Sign with another key than the issuer's, for a forged certificate */
        signingKey?: PrivateKey;
        vendorId?: number;
        productId?: number;
        /** State a VendorID as this text instead of a valid one, e.g. in lowercase */
        vendorIdText?: string;
        /** Omit the cRLSign key usage */
        withoutCrlSign?: boolean;
        /** Omit the keyCertSign key usage of a CA */
        withoutKeyCertSign?: boolean;
        /** State another issuer name than the issuer's */
        issuerName?: string;
        serialNumber?: string;
        /** Omit the basic constraints extension */
        withoutBasicConstraints?: boolean;
    },
): Promise<Issued> {
    const key = options.key ?? (await crypto.createKeyPair());
    const skid = Bytes.of(await crypto.computeHash(key.publicKey, "SHA-1"));
    const issuer = options.issuer;
    const akid = issuer?.skid ?? skid;
    const now = Time.now;
    const der = X509.certificateToDer(
        await X509.sign(crypto, options.signingKey ?? issuer?.key ?? key, {
            serialNumber: Bytes.fromHex(options.serialNumber ?? "01"),
            signatureAlgorithm: X962.EcdsaWithSHA256,
            issuer:
                issuer === undefined
                    ? nameOf(options.issuerName ?? name, options)
                    : nameOf(options.issuerName ?? issuer.name, issuer.ids),
            subject: nameOf(name, options),
            validity: { notBefore: new Date(now.getTime() - DAY_MS), notAfter: new Date(now.getTime() + DAY_MS) },
            publicKey: X962.PublicKeyEcPrime256v1(key.publicKey),
            extensions: {
                ...(options.withoutBasicConstraints
                    ? {}
                    : {
                          basicConstraints: options.ca
                              ? { isCa: true, pathLen: issuer === undefined ? 1 : 0 }
                              : { isCa: false },
                      }),
                keyUsage: options.ca
                    ? { keyCertSign: !options.withoutKeyCertSign, cRLSign: !options.withoutCrlSign }
                    : { cRLSign: !options.withoutCrlSign, digitalSignature: options.withoutCrlSign },
                subjectKeyIdentifier: skid,
                ...(options.authorityKeyIdentifier === false ? {} : { authorityKeyIdentifier: akid }),
            },
        }),
    );
    return {
        der,
        key,
        skid,
        name,
        ids: { vendorId: options.vendorId, productId: options.productId, vendorIdText: options.vendorIdText },
        crlSigner: { key, subjectKeyId: skid, subjectDer: Bytes.of(DerCodec.encode(nameOf(name, options))) },
    };
}

const hexOf = (bytes: Bytes) => Bytes.toHex(bytes).toUpperCase();

interface Point {
    signer: { der: Bytes };
    delegator?: Issued;
    isPAA: boolean;
    vid?: number;
    pid?: number;
    /** The entry's IssuerSubjectKeyID where it should differ from the issuer looked up */
    issuerSkid?: Bytes;
    /** The DCL's SHA-256 digest of the CRL, base64 */
    dataDigest?: string;
    dataUrl?: string;
    crl: Bytes;
}

describe("DclCertificateService CRL authentication (Matter Core §6.2.4.1)", () => {
    let fetchMock: MockFetch;
    let environment: Environment;
    let service: DclCertificateService | undefined;
    let paa: Issued;

    before(async () => {
        paa = await issue("Test PAA", { ca: true });
    });

    beforeEach(() => {
        fetchMock = new MockFetch();
        environment = new Environment("test");
        new MockStorageService(environment);
        environment.set(Crypto, crypto);
    });

    afterEach(async () => {
        fetchMock.uninstall();
        await service?.close();
        service = undefined;
    });

    /** Register the distribution points for `issuerSkid` and start a service trusting `trusted`. */
    async function serve(
        issuerSkid: Bytes,
        points: Point[],
        trusted: Array<Bytes | { der: Bytes; kind: DclCertificateService.CertificateKind }> = [paa.der],
    ) {
        const skid = hexOf(issuerSkid);
        fetchMock.addResponse("/dcl/pki/root-certificates", {
            approvedRootCertificates: { schemaVersion: 0, certs: [] },
        });
        fetchMock.addResponse(`/dcl/pki/revocation-points/${skid}`, {
            pkiRevocationDistributionPointsByIssuerSubjectKeyID: {
                issuerSubjectKeyID: skid,
                points: points.map((point, index) => ({
                    vid: point.vid ?? 0xfff1,
                    ...(point.pid === undefined ? {} : { pid: point.pid }),
                    isPAA: point.isPAA,
                    label: `point-${index}`,
                    crlSignerDelegator: point.delegator === undefined ? "" : pemEncode(point.delegator.der),
                    crlSignerCertificate: pemEncode(point.signer.der),
                    issuerSubjectKeyID: point.issuerSkid === undefined ? skid : hexOf(point.issuerSkid),
                    dataURL: point.dataUrl ?? `https://example.com/${index}.crl`,
                    dataFileSize: "",
                    dataDigest: point.dataDigest ?? "",
                    dataDigestType: point.dataDigest === undefined ? 0 : 1,
                    revocationType: 1,
                    schemaVersion: 0,
                })),
                schemaVersion: 0,
            },
        });
        points.forEach((point, index) => {
            fetchMock.addResponse(point.dataUrl ?? `https://example.com/${index}.crl`, point.crl, { binary: true });
        });
        fetchMock.install();

        // addCertificate() refuses a CD signer the CSA did not issue, so such an entry arrives as a seed, unverified
        const cdSigners = trusted.flatMap(entry =>
            !Bytes.isBytes(entry) && entry.kind === "CDSigner"
                ? [
                      {
                          subjectKeyId: hexOf(Paa.fromAsn1(entry.der).cert.extensions.subjectKeyIdentifier),
                          derHex: Bytes.toHex(entry.der),
                          kind: "production" as const,
                      },
                  ]
                : [],
        );
        service = new DclCertificateService(environment, {
            updateInterval: null,
            seed: {
                cdSigners: {
                    builtAt: new Date(0).toISOString(),
                    expectedCount: cdSigners.length,
                    entries: (async function* () {
                        yield* cdSigners;
                    })(),
                },
            },
        });
        await service.construction;
        for (const entry of trusted) {
            const { der, kind } = Bytes.isBytes(entry) ? { der: entry, kind: "PAA" as const } : entry;
            if (kind === "PAA") {
                await service.addCertificate(der, kind, { isProduction: false });
            }
        }
        return service;
    }

    async function revoked(
        issuerSkid: Bytes,
        points: Point[],
        serial = REVOKED,
        trusted?: Array<Bytes | { der: Bytes; kind: DclCertificateService.CertificateKind }>,
    ) {
        return (await serve(issuerSkid, points, trusted)).isRevoked(hexOf(issuerSkid), serial);
    }

    const crlBy = (signer: TestCrlSigner, options?: Parameters<typeof buildSignedTestCrl>[3], serials = [REVOKED]) =>
        buildSignedTestCrl(crypto, signer, serials, options);

    describe("signer forms (§11.23.11.6)", () => {
        it("accepts a self-signed PAA that is approved", async () => {
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner) }])).true;
        });

        it("accepts an approved self-signed PAA without an authority key identifier", async () => {
            const bare = await issue("Bare PAA", { ca: true, authorityKeyIdentifier: false });
            expect(
                await revoked(bare.skid, [{ signer: bare, isPAA: true, crl: await crlBy(bare.crlSigner) }], REVOKED, [
                    bare.der,
                ]),
            ).true;
        });

        it("ignores a self-signed signer that is not an approved PAA", async () => {
            const stranger = await issue("Stranger", { ca: true });
            expect(
                await revoked(stranger.skid, [{ signer: stranger, isPAA: true, crl: await crlBy(stranger.crlSigner) }]),
            ).false;
        });

        it("ignores a self-signed signer that differs from the approved PAA with its key", async () => {
            const reissued = await issue(paa.name, { ca: true, key: paa.key, serialNumber: "02" });
            expect(reissued.skid).deep.equals(paa.skid);
            expect(await revoked(paa.skid, [{ signer: reissued, isPAA: true, crl: await crlBy(paa.crlSigner) }])).false;
        });

        it("ignores a self-signed signer on an entry for a PAI", async () => {
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: false, crl: await crlBy(paa.crlSigner) }])).false;
        });

        for (const authorityKeyIdentifier of [true, false]) {
            it(`accepts a signer the entry's PAA delegated ${authorityKeyIdentifier ? "with" : "without"} an authority key identifier`, async () => {
                const delegate = await issue("PAA CRL signer", { issuer: paa, ca: false, authorityKeyIdentifier });
                expect(
                    await revoked(paa.skid, [{ signer: delegate, isPAA: true, crl: await crlBy(delegate.crlSigner) }]),
                ).true;
            });
        }

        it("ignores a PAA-delegated signer that names another issuer", async () => {
            const delegate = await issue("PAA CRL signer", { issuer: paa, ca: false, issuerName: "Not the PAA" });
            expect(await revoked(paa.skid, [{ signer: delegate, isPAA: true, crl: await crlBy(delegate.crlSigner) }]))
                .false;
        });

        it("accepts a PAA-delegated signer without basic constraints", async () => {
            const delegate = await issue("PAA CRL signer", { issuer: paa, ca: false, withoutBasicConstraints: true });
            expect(await revoked(paa.skid, [{ signer: delegate, isPAA: true, crl: await crlBy(delegate.crlSigner) }]))
                .true;
        });

        it("ignores a PAA-delegated signer whose PAA may not sign certificates", async () => {
            const restrictedPaa = await issue("Restricted PAA", { ca: true, withoutKeyCertSign: true });
            const delegate = await issue("PAA CRL signer", { issuer: restrictedPaa, ca: false });
            expect(
                await revoked(
                    restrictedPaa.skid,
                    [{ signer: delegate, isPAA: true, crl: await crlBy(delegate.crlSigner) }],
                    REVOKED,
                    [restrictedPaa.der],
                ),
            ).false;
        });

        it("accepts a PAA-delegated signer that shares its PAA's name", async () => {
            const delegate = await issue(paa.name, { issuer: paa, ca: false });
            expect(await revoked(paa.skid, [{ signer: delegate, isPAA: true, crl: await crlBy(delegate.crlSigner) }]))
                .true;
        });

        it("ignores a PAA-delegated signer with the PAA's name but another key's signature", async () => {
            const forger = await crypto.createKeyPair();
            const delegate = await issue("PAA CRL signer", { issuer: paa, ca: false, signingKey: forger });
            expect(await revoked(paa.skid, [{ signer: delegate, isPAA: true, crl: await crlBy(delegate.crlSigner) }]))
                .false;
        });

        it("ignores a PAI posing as a PAA-delegated signer", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1 });
            expect(await revoked(paa.skid, [{ signer: pai, isPAA: true, crl: await crlBy(pai.crlSigner) }])).false;
        });

        it("ignores a signer without the cRLSign key usage", async () => {
            const delegate = await issue("PAA CRL signer", { issuer: paa, ca: false, withoutCrlSign: true });
            expect(await revoked(paa.skid, [{ signer: delegate, isPAA: true, crl: await crlBy(delegate.crlSigner) }]))
                .false;
        });

        it("ignores a delegated signer anchored at a CD signer rather than a PAA", async () => {
            const delegate = await issue("PAA CRL signer", { issuer: paa, ca: false });
            expect(
                await revoked(
                    paa.skid,
                    [{ signer: delegate, isPAA: true, crl: await crlBy(delegate.crlSigner) }],
                    REVOKED,
                    [{ der: paa.der, kind: "CDSigner" }],
                ),
            ).false;
        });

        it("ignores a PAA-delegated signer another PAA issued", async () => {
            const otherPaa = await issue("Other PAA", { ca: true });
            const delegate = await issue("PAA CRL signer", { issuer: otherPaa, ca: false });
            expect(
                await revoked(
                    paa.skid,
                    [{ signer: delegate, isPAA: true, crl: await crlBy(delegate.crlSigner) }],
                    REVOKED,
                    [paa.der, otherPaa.der],
                ),
            ).false;
        });

        it("accepts a PAI signing its own CRL", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1 });
            expect(await revoked(pai.skid, [{ signer: pai, isPAA: false, crl: await crlBy(pai.crlSigner) }])).true;
        });

        it("ignores a PAI signing its own CRL that violates the PAI profile", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1, withoutKeyCertSign: true });
            expect(await revoked(pai.skid, [{ signer: pai, isPAA: false, crl: await crlBy(pai.crlSigner) }])).false;
        });

        it("ignores a PAI that does not chain to an approved PAA", async () => {
            const strangerPaa = await issue("Stranger PAA", { ca: true });
            const pai = await issue("Test PAI", { issuer: strangerPaa, ca: true, vendorId: 0xfff1 });
            expect(await revoked(pai.skid, [{ signer: pai, isPAA: false, crl: await crlBy(pai.crlSigner) }])).false;
        });

        it("ignores a PAI signing the CRL of another issuer", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1 });
            const otherPai = await issue("Other PAI", { issuer: paa, ca: true, vendorId: 0xfff1 });
            expect(await revoked(otherPai.skid, [{ signer: pai, isPAA: false, crl: await crlBy(pai.crlSigner) }]))
                .false;
        });

        it("accepts a signer a PAI delegated, given that PAI as delegator", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1 });
            const delegate = await issue("PAI CRL signer", { issuer: pai, ca: false });
            expect(
                await revoked(pai.skid, [
                    { signer: delegate, delegator: pai, isPAA: false, crl: await crlBy(delegate.crlSigner) },
                ]),
            ).true;
        });

        it("accepts a signer a PAI delegated without basic constraints", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1 });
            const delegate = await issue("PAI CRL signer", { issuer: pai, ca: false, withoutBasicConstraints: true });
            expect(
                await revoked(pai.skid, [
                    { signer: delegate, delegator: pai, isPAA: false, crl: await crlBy(delegate.crlSigner) },
                ]),
            ).true;
        });

        it("ignores a PAI-delegated signer given without its delegator", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1 });
            const delegate = await issue("PAI CRL signer", { issuer: pai, ca: false });
            expect(await revoked(pai.skid, [{ signer: delegate, isPAA: false, crl: await crlBy(delegate.crlSigner) }]))
                .false;
        });

        it("ignores a delegator that violates the PAI profile by not being a CA", async () => {
            // Issued by the approved PAA, so only its missing CA flag disqualifies it
            const notPai = await issue("Not a PAI", { issuer: paa, ca: false, vendorId: 0xfff1 });
            const delegate = await issue("PAI CRL signer", { issuer: notPai, ca: false });
            expect(
                await revoked(notPai.skid, [
                    { signer: delegate, delegator: notPai, isPAA: false, crl: await crlBy(delegate.crlSigner) },
                ]),
            ).false;
        });

        it("ignores a delegator that violates the PAI profile by lacking keyCertSign", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1, withoutKeyCertSign: true });
            const delegate = await issue("PAI CRL signer", { issuer: pai, ca: false });
            expect(
                await revoked(pai.skid, [
                    { signer: delegate, delegator: pai, isPAA: false, crl: await crlBy(delegate.crlSigner) },
                ]),
            ).false;
        });

        it("ignores a PAI-delegated signer the delegator did not issue", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1 });
            const otherPai = await issue("Other PAI", { issuer: paa, ca: true, vendorId: 0xfff1 });
            const delegate = await issue("PAI CRL signer", { issuer: otherPai, ca: false });
            expect(
                await revoked(pai.skid, [
                    { signer: delegate, delegator: pai, isPAA: false, crl: await crlBy(delegate.crlSigner) },
                ]),
            ).false;
        });
    });

    describe("vendor and product (steps 3 and 4)", () => {
        it("ignores a PAA signer of another vendor", async () => {
            const vendorPaa = await issue("Vendor PAA", { ca: true, vendorId: 0xfff2 });
            expect(
                await revoked(
                    vendorPaa.skid,
                    [{ signer: vendorPaa, isPAA: true, vid: 0xfff1, crl: await crlBy(vendorPaa.crlSigner) }],
                    REVOKED,
                    [vendorPaa.der],
                ),
            ).false;
        });

        it("ignores a PAA-delegated signer whose VendorID is malformed", async () => {
            const delegate = await issue("PAA CRL signer", { issuer: paa, ca: false, vendorIdText: "fff1" });
            expect(
                await revoked(paa.skid, [
                    { signer: delegate, isPAA: true, vid: 0xfff1, crl: await crlBy(delegate.crlSigner) },
                ]),
            ).false;
        });

        it("ignores a PAI signer whose VendorID is malformed", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorIdText: "fff1" });
            expect(
                await revoked(pai.skid, [{ signer: pai, isPAA: false, vid: 0xfff1, crl: await crlBy(pai.crlSigner) }]),
            ).false;
        });

        it("ignores a PAI without a VendorID", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true });
            expect(await revoked(pai.skid, [{ signer: pai, isPAA: false, crl: await crlBy(pai.crlSigner) }])).false;
        });

        it("accepts a PAA without a VendorID", async () => {
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner) }])).true;
        });

        it("accepts a PAI of the entry's vendor and product", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1, productId: 0x8000 });
            expect(
                await revoked(pai.skid, [
                    { signer: pai, isPAA: false, vid: 0xfff1, pid: 0x8000, crl: await crlBy(pai.crlSigner) },
                ]),
            ).true;
        });

        it("accepts a PAI with product ID 0 on an entry the DCL states without product", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1, productId: 0 });
            expect(
                await revoked(pai.skid, [{ signer: pai, isPAA: false, vid: 0xfff1, crl: await crlBy(pai.crlSigner) }]),
            ).true;
        });

        for (const [description, pid] of [
            ["another product", 0x8001],
            ["no product", undefined],
        ] as const) {
            it(`ignores a PAI with a product ID on an entry for ${description}`, async () => {
                const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1, productId: 0x8000 });
                expect(
                    await revoked(pai.skid, [
                        { signer: pai, isPAA: false, vid: 0xfff1, pid, crl: await crlBy(pai.crlSigner) },
                    ]),
                ).false;
            });
        }
    });

    describe("CRL checks", () => {
        it("ignores a CRL whose authority key identifier names another signer (step 7.1)", async () => {
            const crl = await crlBy({ ...paa.crlSigner, subjectKeyId: new Uint8Array(20) });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).false;
        });

        it("accepts a CRL whose issuer encodes the signer's name as another string type (RFC 5280 §7.1)", async () => {
            const printable = Bytes.of(DerCodec.encode({ commonName: X520.CommonName(paa.name.toUpperCase(), true) }));
            const crl = await crlBy(paa.crlSigner, { issuerDnDer: printable });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).true;
        });

        it("ignores a CRL whose issuer is not the signer (RFC 5280 §5.1.2.3)", async () => {
            const crl = await crlBy(paa.crlSigner, { issuerDnDer: Bytes.of(DerCodec.encode(nameOf("Someone else"))) });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).false;
        });

        it("ignores a CRL without a signature (step 8)", async () => {
            const crl = await crlBy(paa.crlSigner, { withoutSignature: true });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).false;
        });

        it("ignores a CRL whose signature BIT STRING states unused bits (step 8)", async () => {
            const crl = await crlBy(paa.crlSigner, { signaturePadding: 1 });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).false;
        });

        it("ignores a CRL whose outer signature algorithm differs from the signed one (step 8)", async () => {
            const crl = await crlBy(paa.crlSigner, { tbsSignatureAlgorithm: MlDsa.AlgorithmIdentifier("ML-DSA-44") });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).false;
        });

        it("ignores a CRL whose signature algorithm is neither ecdsa-with-SHA256 nor ML-DSA (step 8)", async () => {
            // ecdsa-with-SHA384 stated, while the key signs with SHA-256
            const crl = await crlBy(paa.crlSigner, { signatureAlgorithm: DerObject("2a8648ce3d040303") });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).false;
        });

        it("ignores a CRL signed with a key other than the signer's (step 8)", async () => {
            const impostor = await crypto.createKeyPair();
            const crl = await crlBy({ ...paa.crlSigner, key: impostor });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).false;
        });

        it("ignores a CRL with an unsupported critical extension such as a delta CRL indicator", async () => {
            const crl = await crlBy(paa.crlSigner, {
                extensions: {
                    deltaCrlIndicator: DerObject("551d1b", { critical: true, value: DerCodec.encode(1) }),
                },
            });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).false;
        });

        it("ignores a CRL whose entry carries an unsupported critical extension", async () => {
            const crl = await crlBy(paa.crlSigner, {
                entryExtensions: { unknown: DerObject("2a0304", { critical: true, value: DerCodec.encode(1) }) },
            });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).false;
        });
    });

    describe("authority name (steps 9 and 10)", () => {
        it("files the revocations of an indirect CRL under the delegating PAI's name", async () => {
            const pai = await issue("Test PAI", { issuer: paa, ca: true, vendorId: 0xfff1 });
            const delegate = await issue("PAI CRL signer", { issuer: pai, ca: false });
            const crl = await crlBy(delegate.crlSigner, {
                issuerDnDer: Bytes.of(DerCodec.encode(nameOf(delegate.name))),
            });
            const dcl = await serve(pai.skid, [{ signer: delegate, delegator: pai, isPAA: false, crl }]);

            expect(await dcl.isRevoked(hexOf(pai.skid), REVOKED, hexOf(DerCodec.encode(nameOf(pai.name, pai.ids)))))
                .true;
            expect(await dcl.isRevoked(hexOf(pai.skid), REVOKED, hexOf(DerCodec.encode(nameOf(delegate.name))))).false;
        });

        it("finds revocations for an issuer name the certificate encodes as another string type", async () => {
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner) }]);
            const printable = hexOf(DerCodec.encode({ commonName: X520.CommonName(paa.name, true) }));

            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED, printable)).true;
        });

        const certificateIssuer = (commonName: string, options: { critical?: boolean; names?: number } = {}) => {
            const names: Record<string, ReturnType<typeof ContextTagged>> = {};
            for (let i = 0; i < (options.names ?? 1); i++) {
                names[`directoryName${i}`] = ContextTagged(4, nameOf(commonName));
            }
            return DerObject("551d1d", {
                ...(options.critical === false ? {} : { critical: true }),
                value: DerCodec.encode(names),
            });
        };

        for (const [description, options] of [
            ["is not critical", { critical: false }],
            ["names more than one issuer", { names: 2 }],
        ] as const) {
            it(`ignores a CRL whose certificateIssuer ${description} (RFC 5280 §5.3.3)`, async () => {
                // Naming the authority itself, so only the malformed shape can refuse the CRL
                const crl = await crlBy(paa.crlSigner, {
                    entryExtensions: { certificateIssuer: certificateIssuer(paa.name, options) },
                });
                expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).false;
            });
        }

        it("ignores entries whose certificateIssuer names another authority (step 10.1)", async () => {
            const crl = await crlBy(
                paa.crlSigner,
                { entryExtensions: [{ certificateIssuer: certificateIssuer("Someone else") }, undefined] },
                [OTHER_REVOKED, REVOKED],
            );
            // The first entry's issuer carries over to the second (RFC 5280 §5.3.3)
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl }]);

            expect(await dcl.isRevoked(hexOf(paa.skid), OTHER_REVOKED)).false;
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
        });

        it("keeps entries whose certificateIssuer encodes the authority's name as another string type", async () => {
            const printable = DerObject("551d1d", {
                critical: true,
                value: DerCodec.encode({
                    directoryName: ContextTagged(4, { commonName: X520.CommonName(paa.name, true) }),
                }),
            });
            const crl = await crlBy(paa.crlSigner, { entryExtensions: { certificateIssuer: printable } });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).true;
        });

        it("keeps entries once certificateIssuer names the authority again (step 10.1)", async () => {
            const crl = await crlBy(
                paa.crlSigner,
                {
                    entryExtensions: [
                        { certificateIssuer: certificateIssuer("Someone else") },
                        { certificateIssuer: certificateIssuer(paa.name) },
                    ],
                },
                [OTHER_REVOKED, REVOKED],
            );
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl }]);

            expect(await dcl.isRevoked(hexOf(paa.skid), OTHER_REVOKED)).false;
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
        });
    });

    it("ignores an entry for another issuer in the response (§11.23.11.7)", async () => {
        // A genuine CRL of the other issuer, returned for the wrong lookup
        const other = await issue("Other PAA", { ca: true });
        const dcl = await serve(
            paa.skid,
            [{ signer: other, isPAA: true, issuerSkid: other.skid, crl: await crlBy(other.crlSigner) }],
            [paa.der, other.der],
        );

        expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
    });

    describe("partitioned revocation lists (step 7.2)", () => {
        async function partition(url: string, options: Parameters<typeof buildSignedTestCrl>[3], serials: string[]) {
            return { signer: paa, isPAA: true, dataUrl: url, crl: await crlBy(paa.crlSigner, options, serials) };
        }
        const A = "https://example.com/a.crl";
        const B = "https://example.com/b.crl";

        it("combines the revocations of every partition", async () => {
            const dcl = await serve(paa.skid, [
                await partition(A, { distributionPoint: A }, [REVOKED]),
                await partition(B, { distributionPoint: B }, [OTHER_REVOKED]),
            ]);

            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            expect(await dcl.isRevoked(hexOf(paa.skid), OTHER_REVOKED)).true;
        });

        for (const [description, options] of [
            ["does not name its URL", { distributionPoint: "https://example.com/elsewhere.crl" }],
            ["is not critical", { distributionPoint: B, distributionPointCritical: false }],
            ["names more than its URL", { distributionPoint: [B, "https://example.com/c.crl"] }],
            ["is missing", {}],
        ] as const) {
            it(`ignores a partition whose Issuing Distribution Point ${description}`, async () => {
                const dcl = await serve(paa.skid, [
                    await partition(A, { distributionPoint: A }, [REVOKED]),
                    await partition(B, options, [OTHER_REVOKED]),
                ]);

                expect(await dcl.isRevoked(hexOf(paa.skid), OTHER_REVOKED)).false;
                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            });
        }

        it("requires no Issuing Distribution Point from entries of different vendors", async () => {
            const dcl = await serve(paa.skid, [
                { ...(await partition(A, {}, [REVOKED])), vid: 0xfff1 },
                { ...(await partition(B, {}, [OTHER_REVOKED])), vid: 0xfff2 },
            ]);

            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            expect(await dcl.isRevoked(hexOf(paa.skid), OTHER_REVOKED)).true;
        });
    });

    describe("issue dates", () => {
        afterEach(() => MockTime.disable());

        const crlDownloads = () =>
            fetchMock.getCallLog().filter(call => call.url.startsWith("https://example.com/")).length;
        const daysAgo = (days: number) => new Date(Time.nowMs - days * DAY_MS);

        /** Close the service and start another on the same storage, as a restart does. */
        async function restart() {
            await service?.close();
            service = undefined;
            fetchMock.uninstall();
        }

        for (const [field, utcTime] of [
            ["thisUpdate", "250101000000"],
            ["nextUpdate", "260101000000"],
        ]) {
            it(`does not parse a CRL whose ${field} is not in an RFC 5280 form`, async () => {
                const crl = Bytes.toHex(await crlBy(paa.crlSigner, {}, []));
                const valid = `170d${Bytes.toHex(Bytes.fromString(utcTime))}5a`;
                expect(crl.split(valid)).length(2);
                // The closing "Z" rewritten in place to "+"
                const malformed = Bytes.fromHex(crl.replace(valid, `${valid.slice(0, -2)}2b`));
                expect(() => DclCertificateService.parseCrl(malformed)).throws(DerError, /Invalid DER time/);
            });
        }

        it("ignores a CRL without thisUpdate (RFC 5280 §5.1.2.4)", async () => {
            const crl = await crlBy(paa.crlSigner, { thisUpdate: null, nextUpdate: null });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).false;
        });

        it("keeps the CRL accepted before when an older one is downloaded later", async () => {
            const newer = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) });
            const older = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(30) }, []);
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: newer }])).true;
            await restart();

            const logs = await captureLogs(async () => {
                expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: older }])).true;
            });
            const reports = logs.filter(({ message }) => message.includes("before the one accepted from there"));
            expect(reports.map(({ level }) => level)).deep.equals([LogLevel.NOTICE]);
        });

        it("uses a downloaded CRL issued before one accepted earlier that is dated in the future", async () => {
            const future = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(-10), nextUpdate: daysAgo(-40) }, []);
            const current = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: future }])).false;
            await restart();

            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: current }])).true;
        });

        it("uses the CRL accepted before when the download is rejected", async () => {
            const crl = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).true;
            await restart();

            const older = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(30) }, []);
            const logs = await captureLogs(async () => {
                expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: older, dataDigest: "AAAA" }])).true;
            });
            const reports = logs.filter(({ message }) => message.includes("Using the CRL accepted before"));
            expect(reports.map(({ level }) => level)).deep.equals([LogLevel.NOTICE]);
            expect(reports[0].message).contains("digest mismatch");
        });

        for (const [description, listNone] of [
            ["lists no distribution point", () => serve(paa.skid, [])],
            [
                "answers not found",
                async () => {
                    const dcl = await serve(paa.skid, []);
                    fetchMock.addResponse(
                        `/dcl/pki/revocation-points/${hexOf(paa.skid)}`,
                        { code: 5, message: "rpc error: not found", details: [] },
                        { status: 404 },
                    );
                    return dcl;
                },
            ],
        ] as const) {
            it(`forgets the CRLs of an issuer once the DCL ${description}`, async () => {
                const crl = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) });
                expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).true;
                await restart();
                expect(await (await listNone()).isRevoked(hexOf(paa.skid), REVOKED)).false;
                await restart();

                const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl }]);
                fetchMock.addResponse("https://example.com/0.crl", "unavailable", { status: 503 });
                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
            });
        }

        it("keeps the CRL accepted before while the signer of its distribution point is refused", async () => {
            const crl = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).true;
            await restart();
            const untrusted = await issue("Untrusted PAA", { ca: true });
            expect(await revoked(paa.skid, [{ signer: untrusted, isPAA: true, crl }])).false;
            await restart();

            const older = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(30) }, []);
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: older }])).true;
        });

        it("uses the CRL accepted before while its distribution point is unreachable", async () => {
            const url = "https://example.com/0.crl";
            const newer = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: newer }])).true;
            await restart();
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl: newer }]);
            fetchMock.addResponse(url, "unavailable", { status: 503 });
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            await restart();

            const older = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(30) }, []);
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: older }])).true;
        });

        it("uses a downloaded CRL issued at the same time as the one accepted before", async () => {
            const issued = daysAgo(1);
            expect(
                await revoked(paa.skid, [
                    { signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner, { thisUpdate: issued }, []) },
                ]),
            ).false;
            await restart();

            expect(
                await revoked(paa.skid, [
                    { signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner, { thisUpdate: issued }) },
                ]),
            ).true;
        });

        for (const [days, kept] of [
            [179, true],
            [181, false],
        ] as const) {
            it(`${kept ? "keeps" : "removes"} the CRLs of an issuer not looked up for ${days} days`, async () => {
                MockTime.reset(Date.now());
                const newer = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1), nextUpdate: daysAgo(-400) });
                const older = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(30), nextUpdate: daysAgo(-400) }, []);
                expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: newer }])).true;
                await restart();
                MockTime.reset(Time.nowMs + days * DAY_MS);

                expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: older }])).equals(kept);
            });
        }

        it("keeps the CRLs of an issuer looked up from the cache for 181 days", async () => {
            MockTime.reset(Date.now());
            const newer = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1), nextUpdate: daysAgo(-400) });
            const older = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(30), nextUpdate: daysAgo(-400) }, []);
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl: newer }]);
            for (let hour = 0; hour < 181 * 24; hour += 30 / 60) {
                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
                await MockTime.advance(30 * 60_000);
            }
            await dcl.update();
            await restart();

            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: older }])).true;
        });

        it("downloads the CRL again after an hour although it is looked up every 30 minutes", async () => {
            MockTime.reset(Date.now());
            const url = "https://example.com/0.crl";
            const dcl = await serve(paa.skid, [
                { signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner, { thisUpdate: daysAgo(2) }, []) },
            ]);
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
            fetchMock.addResponse(url, await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) }), { binary: true });

            const answers = new Array<boolean>();
            for (let step = 0; step < 3; step++) {
                await MockTime.advance(30 * 60_000);
                answers.push(await dcl.isRevoked(hexOf(paa.skid), REVOKED));
            }
            expect(answers).deep.equals([false, true, true]);
        });

        it("answers from the cached lookup when the lookup made after an hour fails", async () => {
            MockTime.reset(Date.now());
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner) }]);
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            fetchMock.addResponse(`/dcl/pki/revocation-points/${hexOf(paa.skid)}`, "unavailable", { status: 503 });
            await MockTime.advance(30 * 60_000);
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            const pointLookups = () =>
                fetchMock.getCallLog().filter(call => call.url.includes("/dcl/pki/revocation-points/")).length;
            const before = pointLookups();
            await MockTime.advance(40 * 60_000);
            expect(await Promise.all([1, 2].map(() => dcl.isRevoked(hexOf(paa.skid), REVOKED)))).deep.equals([
                true,
                true,
            ]);
            expect(pointLookups()).greaterThan(before);
            await MockTime.advance(10 * 60_000);
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
        });

        it("answers from the newest partial lookup when a later lookup fails", async () => {
            const A = "https://example.com/a.crl";
            const B = "https://example.com/b.crl";
            const dcl = await serve(paa.skid, [
                {
                    signer: paa,
                    isPAA: true,
                    dataUrl: A,
                    crl: await crlBy(paa.crlSigner, { distributionPoint: A, thisUpdate: daysAgo(2) }, []),
                },
                {
                    signer: paa,
                    isPAA: true,
                    dataUrl: B,
                    crl: await crlBy(paa.crlSigner, { distributionPoint: B }, [OTHER_REVOKED]),
                },
            ]);
            fetchMock.addResponse(B, "unavailable", { status: 503 });
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;

            fetchMock.addResponse(
                A,
                await crlBy(paa.crlSigner, { distributionPoint: A, thisUpdate: daysAgo(1) }, [REVOKED]),
                { binary: true },
            );
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;

            fetchMock.addResponse(`/dcl/pki/revocation-points/${hexOf(paa.skid)}`, "unavailable", { status: 503 });
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
        });

        it("does not warn on the first lookup of an issuer", async () => {
            const logs = await captureLogs(async () => {
                expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner) }])).true;
            });
            expect(logs.filter(({ level }) => level >= LogLevel.WARN).map(({ message }) => message)).deep.equals([]);
        });

        /** Record every write to the CRL storage contexts, as "set crls" or "delete crlLookups". */
        function recordCrlWrites() {
            const storage = environment.get(StorageService);
            if (!(storage instanceof MockStorageService)) {
                expect.fail("the test environment has no MockStorageService");
            }
            const driver = storage.store("certificates");
            const writes = new Array<string>();
            const record = (op: string, contexts: string[]) => {
                const context = contexts.at(-1);
                if (context === "crls" || context === "crlLookups") {
                    writes.push(`${op} ${context}`);
                }
            };
            const { set, delete: remove } = driver;
            driver.set = (contexts, ...rest) => {
                record("set", contexts);
                return set.call(driver, contexts, ...rest);
            };
            driver.delete = (contexts, key) => {
                record("delete", contexts);
                return remove.call(driver, contexts, key);
            };
            return writes;
        }

        it("writes the CRLs of an issuer only when they changed", async () => {
            const writes = recordCrlWrites();
            MockTime.reset(Date.now());
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner) }]);
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            await MockTime.advance(2 * 3_600_000);
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;

            expect(writes).deep.equals(["set crlLookups", "set crls"]);
            await MockTime.advance(24 * 3_600_000);
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            expect(writes).deep.equals(["set crlLookups", "set crls", "set crlLookups"]);

            await dcl.deleteCertificate(paa.skid);
            expect(writes.slice(3)).deep.equals(["delete crls", "delete crlLookups"]);
        });

        it("stores a newer CRL from the same distribution point", async () => {
            const url = "https://example.com/0.crl";
            const older = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(30) }, []);
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: older }])).false;
            await restart();
            const dcl = await serve(paa.skid, [
                { signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) }) },
            ]);
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            await restart();

            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, dataUrl: url, crl: older }])).true;
        });

        it("writes nothing for an issuer without CRLs", async () => {
            const writes = recordCrlWrites();
            MockTime.reset(Date.now());
            const dcl = await serve(paa.skid, []);
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
            await MockTime.advance(2 * 3_600_000);
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;

            expect(writes).deep.equals([]);
        });

        it("runs one certificate update for concurrent update calls", async () => {
            const dcl = await serve(paa.skid, []);
            const listings = () =>
                fetchMock.getCallLog().filter(call => call.url.includes("/dcl/pki/root-certificates")).length;
            const before = listings();
            await Promise.all([dcl.update(true), dcl.update(true)]);
            expect(listings() - before).equals(1);
        });

        it("removes the CRLs of an issuer together with its certificate", async () => {
            const newer = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) });
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl: newer }]);
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            await dcl.deleteCertificate(paa.skid);
            await restart();

            const older = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(30) }, []);
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: older }])).false;
        });

        it("uses a downloaded CRL issued after the one accepted before", async () => {
            const older = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(30) }, []);
            const newer = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) });
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: older }])).false;
            await restart();

            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl: newer }])).true;
        });

        it("uses the downloaded CRL when the one accepted before no longer passes the checks", async () => {
            const A = "https://example.com/a.crl";
            const B = "https://example.com/b.crl";
            const single = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) }, []);
            expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, dataUrl: A, crl: single }])).false;
            await restart();

            // Now one of two partitions, so the stored CRL lacks the Issuing Distribution Point step 7.2 requires
            const partition = (url: string, serials: string[]) =>
                crlBy(paa.crlSigner, { distributionPoint: url, thisUpdate: daysAgo(30) }, serials);
            expect(
                await revoked(paa.skid, [
                    { signer: paa, isPAA: true, dataUrl: A, crl: await partition(A, [REVOKED]) },
                    { signer: paa, isPAA: true, dataUrl: B, crl: await partition(B, []) },
                ]),
            ).true;
        });

        for (const [description, dates, expected] of [
            ["whose next update is past", () => ({ thisUpdate: daysAgo(60), nextUpdate: daysAgo(30) }), "was due"],
            ["without nextUpdate", () => ({ thisUpdate: daysAgo(1), nextUpdate: null }), "states no next update"],
            ["issued in the future", () => ({ thisUpdate: daysAgo(-1), nextUpdate: daysAgo(-30) }), "in the future"],
        ] as const) {
            it(`reports a CRL ${description} as a notice once`, async () => {
                MockTime.reset(Date.now());
                const crl = await crlBy(paa.crlSigner, dates());
                const logs = await captureLogs(async () => {
                    const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl }]);
                    expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
                    // Past the revocation cache's hour, so the CRL is downloaded again
                    await MockTime.advance(2 * 3_600_000);
                    expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
                });
                expect(crlDownloads()).equals(2);
                const notices = logs.filter(({ message }) => message.includes("may not list recent revocations"));
                expect(notices.map(({ level }) => level)).deep.equals([LogLevel.NOTICE, LogLevel.DEBUG]);
                expect(notices[0].message).contains(expected);
            });
        }

        it("reports a rejected distribution point as a notice once", async () => {
            MockTime.reset(Date.now());
            const crl = await crlBy(paa.crlSigner, { withoutSignature: true });
            const logs = await captureLogs(async () => {
                const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl }]);
                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
                await MockTime.advance(2 * 3_600_000);
                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
            });
            expect(crlDownloads()).equals(2);
            const reports = logs.filter(({ message }) => message.includes("Ignoring revocation point"));
            expect(reports.map(({ level }) => level)).deep.equals([LogLevel.NOTICE, LogLevel.DEBUG]);
        });

        it("reports an unreachable distribution point as a notice once", async () => {
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner) }]);
            fetchMock.addResponse("https://example.com/0.crl", "unavailable", { status: 503 });
            const logs = await captureLogs(async () => {
                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
            });
            const reports = logs.filter(({ message }) => message.includes("Failed to process revocation point"));
            expect(reports.map(({ level }) => level)).deep.equals([LogLevel.NOTICE, LogLevel.DEBUG]);
            expect(reports[0].message).contains("503");
        });

        it("reports the use of the CRL accepted before again after a download succeeded in between", async () => {
            MockTime.reset(Date.now());
            const url = "https://example.com/0.crl";
            const crl = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1) });
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl }]);
            const expire = () => MockTime.advance(2 * 3_600_000);
            const logs = await captureLogs(async () => {
                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
                for (const available of [false, false, true, false]) {
                    await expire();
                    if (available) {
                        fetchMock.addResponse(url, crl, { binary: true });
                    } else {
                        fetchMock.addResponse(url, "unavailable", { status: 503 });
                    }
                    expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
                }
            });
            const reports = logs.filter(({ message }) => message.includes("Using the CRL accepted before"));
            expect(reports.map(({ level }) => level)).deep.equals([LogLevel.NOTICE, LogLevel.DEBUG, LogLevel.NOTICE]);
        });

        it("does not report a current CRL", async () => {
            const crl = await crlBy(paa.crlSigner, { thisUpdate: daysAgo(1), nextUpdate: daysAgo(-30) });
            const logs = await captureLogs(async () => {
                expect(await revoked(paa.skid, [{ signer: paa, isPAA: true, crl }])).true;
            });
            expect(logs.filter(({ message }) => message.includes("may not list recent revocations"))).length(0);
        });
    });

    describe("retrying", () => {
        const crlDownloads = () =>
            fetchMock.getCallLog().filter(call => call.url.startsWith("https://example.com/")).length;

        it("does not download a rejected CRL again", async () => {
            const crl = await crlBy(paa.crlSigner, { withoutSignature: true });
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl }]);

            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
            expect(crlDownloads()).equals(1);
        });

        it("uses the partitions that did load, and loads the others again next time", async () => {
            const A = "https://example.com/a.crl";
            const B = "https://example.com/b.crl";
            const dcl = await serve(paa.skid, [
                { signer: paa, isPAA: true, dataUrl: A, crl: await crlBy(paa.crlSigner, { distributionPoint: A }) },
                {
                    signer: paa,
                    isPAA: true,
                    dataUrl: B,
                    crl: await crlBy(paa.crlSigner, { distributionPoint: B }, [OTHER_REVOKED]),
                },
            ]);
            fetchMock.addResponse(B, "unavailable", { status: 503 });

            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).true;
            expect(crlDownloads()).equals(4);
        });

        for (const [description, setup] of [
            ["a CRL the server does not have", (url: string) => fetchMock.addResponse(url, "gone", { status: 404 })],
            ["a CRL that does not match the DCL's digest", undefined],
        ] as const) {
            it(`does not download ${description} again`, async () => {
                const crl = await crlBy(paa.crlSigner);
                const dcl = await serve(paa.skid, [
                    { signer: paa, isPAA: true, crl, ...(setup === undefined ? { dataDigest: "AAAA" } : {}) },
                ]);
                setup?.("https://example.com/0.crl");

                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
                expect(crlDownloads()).equals(1);
            });
        }

        for (const status of [408, 429]) {
            it(`downloads again after HTTP ${status}`, async () => {
                const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner) }]);
                fetchMock.addResponse("https://example.com/0.crl", "later", { status });

                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
                expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
                expect(crlDownloads()).equals(2);
            });
        }

        it("downloads again after a transient failure", async () => {
            const dcl = await serve(paa.skid, [{ signer: paa, isPAA: true, crl: await crlBy(paa.crlSigner) }]);
            fetchMock.addResponse("https://example.com/0.crl", "unavailable", { status: 503 });

            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
            expect(await dcl.isRevoked(hexOf(paa.skid), REVOKED)).false;
            expect(crlDownloads()).equals(2);
        });
    });

    /** A CRL signer with an ML-DSA key that the approved EC PAA delegated, and a CRL it signed. */
    async function delegatedMlDsaCrlSigner() {
        const key = await crypto.createMlDsaKeyPair("ML-DSA-44");
        const skid = Bytes.of(await crypto.computeHash(key.publicKey, "SHA-1"));
        const name = "PQC Delegated CRL Signer";
        const now = Time.now;
        const der = X509.certificateToDer(
            await X509.sign(crypto, paa.key, {
                serialNumber: Bytes.fromHex("03"),
                signatureAlgorithm: X962.EcdsaWithSHA256,
                issuer: nameOf(paa.name, paa.ids),
                subject: nameOf(name),
                validity: {
                    notBefore: new Date(now.getTime() - DAY_MS),
                    notAfter: new Date(now.getTime() + DAY_MS),
                },
                publicKey: MlDsa.SubjectPublicKeyInfo("ML-DSA-44", key.publicKey),
                extensions: {
                    basicConstraints: { isCa: false },
                    keyUsage: { cRLSign: true },
                    subjectKeyIdentifier: skid,
                    authorityKeyIdentifier: paa.skid,
                },
            }),
        );
        const crl = await crlBy({ key, subjectKeyId: skid, subjectDer: Bytes.of(DerCodec.encode(nameOf(name))) });
        return { der, crl };
    }

    describe("ML-DSA", () => {
        MockForwardFeatures.enable("pqc-phase-1");

        async function mlDsaPaa(parameterSet: MlDsa.ParameterSet) {
            const key = await crypto.createMlDsaKeyPair(parameterSet);
            const skid = Bytes.of(await crypto.computeHash(key.publicKey, "SHA-1"));
            const name = { commonName: `Matter PQC Test PAA ${parameterSet}`, vendorId: VendorId(0xfff1) };
            const cert = new Paa({
                serialNumber: Bytes.fromHex("01"),
                signatureAlgorithm: 0,
                mlDsaSignature: parameterSet,
                publicKeyAlgorithm: 0,
                ellipticCurveIdentifier: 0,
                ellipticCurvePublicKey: new Uint8Array(),
                mlDsaPublicKey: { parameterSet, key: key.publicKey },
                issuer: name,
                subject: name,
                notBefore: jsToMatterDate(Time.now, -1),
                notAfter: jsToMatterDate(Time.now, 10),
                extensions: {
                    basicConstraints: { isCa: true, pathLen: 1 },
                    keyUsage: { keyCertSign: true, cRLSign: true },
                    subjectKeyIdentifier: skid,
                    authorityKeyIdentifier: skid,
                },
            });
            await cert.sign(crypto, key);
            const der = cert.asSignedDer();
            return { der, skid, crlSigner: { key, subjectKeyId: skid, subjectDer: Paa.fromAsn1(der).cert.subjectDer } };
        }

        it("verifies a CRL signed with ML-DSA", async () => {
            const pqc = await mlDsaPaa("ML-DSA-65");
            const crl = await crlBy(pqc.crlSigner);
            expect(await revoked(pqc.skid, [{ signer: pqc, isPAA: true, crl }], REVOKED, [pqc.der])).true;
        });

        it("ignores an ML-DSA CRL signed with another key", async () => {
            const pqc = await mlDsaPaa("ML-DSA-44");
            const other = await crypto.createMlDsaKeyPair("ML-DSA-44");
            const crl = await crlBy({ ...pqc.crlSigner, key: other });
            expect(await revoked(pqc.skid, [{ signer: pqc, isPAA: true, crl }], REVOKED, [pqc.der])).false;
        });

        it("ignores an ML-DSA CRL whose algorithm identifier carries parameters", async () => {
            const pqc = await mlDsaPaa("ML-DSA-65");
            const crl = await crlBy(pqc.crlSigner, {
                signatureAlgorithm: DerObject(MlDsa.PARAMETERS["ML-DSA-65"].oid, {
                    parameters: { _tag: DerType.Null, _bytes: new Uint8Array() },
                }),
            });
            expect(await revoked(pqc.skid, [{ signer: pqc, isPAA: true, crl }], REVOKED, [pqc.der])).false;
        });

        it("accepts a CRL from an ML-DSA signer the approved PAA delegated", async () => {
            const { der, crl } = await delegatedMlDsaCrlSigner();
            expect(await revoked(paa.skid, [{ signer: { der }, isPAA: true, crl }])).true;
        });

        it("ignores an EC-signed CRL from an ML-DSA signer", async () => {
            const pqc = await mlDsaPaa("ML-DSA-65");
            const crl = await crlBy({ ...pqc.crlSigner, key: paa.key });
            expect(await revoked(pqc.skid, [{ signer: pqc, isPAA: true, crl }], REVOKED, [pqc.der])).false;
        });
    });

    describe("ML-DSA while forward Matter features are off", () => {
        // The cert-testing branch turns forward features on
        before(function () {
            if (Specification.ENABLE_FORWARD_MATTER_FEATURES) {
                this.skip();
            }
        });

        it("ignores a CRL from an ML-DSA signer the approved PAA delegated", async () => {
            const { der, crl } = await delegatedMlDsaCrlSigner();
            expect(await revoked(paa.skid, [{ signer: { der }, isPAA: true, crl }])).false;
        });
    });
});
