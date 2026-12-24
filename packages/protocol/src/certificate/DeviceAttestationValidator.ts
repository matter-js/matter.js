/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    asError,
    Bytes,
    type Crypto,
    Diagnostic,
    EcdsaSignature,
    InternalError,
    type MaybePromise,
    PublicKey,
} from "@matter/general";
import { MATTER_EPOCH_OFFSET_S, type VendorId } from "@matter/types";
import { OPERATIONAL_CREDENTIALS_RESP_MAX, TlvAttestation } from "../common/OperationalCredentialsTypes.js";
import type { DclCertificateService } from "../dcl/DclCertificateService.js";
import { CommissioningError } from "../peer/CommissioningError.js";
import { CdSigners } from "./CdSigners.js";
import { Dac, Paa, Pai } from "./kinds/AttestationCertificates.js";
import { CertificateProfileError } from "./kinds/Certificate.js";
import { mayIssue } from "./kinds/CertificateSignature.js";
import { CertificationDeclaration, CertificationDeclarationFormatError } from "./kinds/CertificationDeclaration.js";
import { CertificationType } from "./kinds/definitions/certification-declaration.js";
import { isLocalDefect } from "./PeerData.js";

/** @see {@link MatterSpecification.v161.Core} § 6.3.1 */
const CD_FORMAT_VERSION = 1;

/** Reasons a device attestation validation can fail or produce warnings. */
export enum DeviceAttestationCheck {
    PaaNotTrusted = "PaaNotTrusted",
    CertificateChainInvalid = "CertificateChainInvalid",
    CertificateExpired = "CertificateExpired",
    VendorIdMismatch = "VendorIdMismatch",
    AttestationSignatureInvalid = "AttestationSignatureInvalid",
    AttestationNonceMismatch = "AttestationNonceMismatch",
    CertificationDeclarationSignatureInvalid = "CertificationDeclarationSignatureInvalid",
    /**
     * A Certification Declaration field does not match the device.  Collected as a recoverable error for the
     * BasicInformation VendorID and ProductID, which the device reports about itself, also when it did not report them;
     * thrown for a mismatch with the DAC or PAI.
     *
     * @see {@link MatterSpecification.v161.Core} § 6.2.3.1
     */
    CertificationDeclarationFieldMismatch = "CertificationDeclarationFieldMismatch",
    CertificateRevoked = "CertificateRevoked",
    FirmwareInfoMismatch = "FirmwareInfoMismatch",
    CertificationTypeProvisional = "CertificationTypeProvisional",
    CertificationTypeTest = "CertificationTypeTest",
    CertificateIdNotVerified = "CertificateIdNotVerified",
    CertificateUnparseable = "CertificateUnparseable",

    /**
     * The DAC parses but violates the DAC certificate profile.
     *
     * @see {@link MatterSpecification.v161.Core} § 6.2.2.3
     */
    DacFormatInvalid = "DacFormatInvalid",

    /**
     * The PAI parses but violates the PAI certificate profile.
     *
     * @see {@link MatterSpecification.v161.Core} § 6.2.2.4
     */
    PaiFormatInvalid = "PaiFormatInvalid",

    AttestationElementsUnparseable = "AttestationElementsUnparseable",

    /**
     * AttestationElements is longer than RESP_MAX.
     *
     * @see {@link MatterSpecification.v161.Core} § 11.18.4.1
     */
    AttestationElementsTooLong = "AttestationElementsTooLong",
    CertificationDeclarationUnparseable = "CertificationDeclarationUnparseable",

    /**
     * The CD breaks an encoding rule of § 6.3.1, such as its CMS envelope or `format_version`, or has a reserved
     * `certification_type`, which CHIP refuses.
     */
    CertificationDeclarationFormatInvalid = "CertificationDeclarationFormatInvalid",

    /**
     * The CD's signer is not known to be a CD signer: neither a built-in CSA key, the Matter test CD signer, nor a
     * CSA-issued certificate from the DCL, the store or a seed. See {@link DclCertificateService.lookupCdSigner}.
     */
    CdSignerUnknown = "CdSignerUnknown",

    /** A CD of certification_type official is signed by the Matter test CD signer. */
    OfficialCdSignedByTestSigner = "OfficialCdSignedByTestSigner",

    /** @deprecated The CD signature is always verified; a CD from an unknown signer fails with {@link CdSignerUnknown}. */
    CdSignerVerificationSkipped = "CdSignerVerificationSkipped",
    PaaTrustStoreTimeMismatch = "PaaTrustStoreTimeMismatch",
    DclServiceUnavailable = "DclServiceUnavailable",
    /**
     * A test PAA or the Matter test CD signer while the trust policy does not accept test certificates. Collected as a
     * recoverable error so the policy decides.
     */
    TrustedAsTestCertificate = "TrustedAsTestCertificate",

    /** An unexpected error during validation (e.g. an unrecoverably corrupt trust-store certificate). */
    ValidationError = "ValidationError",
}

/** A single finding from the attestation validation process. */
export interface AttestationFinding {
    /** Severity. "error" aborts validation unless the check is recoverable (collected instead). */
    level: "error" | "warning" | "info";

    /** The specific check that produced this finding. */
    type: DeviceAttestationCheck;

    /** Human-readable description. */
    message: string;
}

/** Error thrown when device attestation validation encounters a hard failure. */
export class DeviceAttestationError extends CommissioningError {
    /**
     * Findings {@link DeviceAttestationValidator.validate} collected before this failure stopped validation, so a
     * policy can see them next to the failure.
     */
    readonly precedingFindings = new Array<AttestationFinding>();

    constructor(
        readonly failure: DeviceAttestationCheck,
        message: string,
        options?: ErrorOptions,
    ) {
        super(message, options);
    }
}

/**
 * Decode a value the peer supplied, reporting malformed input as an attestation failure rather than letting a decoder
 * error escape.
 */
function parsePeerValue<T>(check: DeviceAttestationCheck, description: string, parse: () => T): T {
    try {
        return parse();
    } catch (cause) {
        if (isLocalDefect(cause) || cause instanceof DeviceAttestationError) {
            throw cause;
        }
        throw new DeviceAttestationError(check, `${description}: ${asError(cause).message}`, { cause });
    }
}

/** Parse the CD the peer supplied, reporting a broken encoding rule apart from a CD that cannot be decoded. */
function parsePeerCertificationDeclaration(declaration: Bytes) {
    return parsePeerValue(
        DeviceAttestationCheck.CertificationDeclarationUnparseable,
        "Device returned a Certification Declaration that cannot be parsed",
        () => {
            try {
                return CertificationDeclaration.parse(declaration);
            } catch (cause) {
                if (cause instanceof CertificationDeclarationFormatError) {
                    throw new DeviceAttestationError(
                        DeviceAttestationCheck.CertificationDeclarationFormatInvalid,
                        `Certification Declaration breaks an encoding rule: ${cause.message}`,
                        { cause },
                    );
                }
                throw cause;
            }
        },
    );
}

/**
 * Parse an attestation certificate the peer supplied, rejecting a missing certificate before the decoder sees it.
 *
 * A certificate that parses but violates its profile is reported as {@link DeviceAttestationCheck.DacFormatInvalid} or
 * {@link DeviceAttestationCheck.PaiFormatInvalid}, anything else that fails as
 * {@link DeviceAttestationCheck.CertificateUnparseable}.
 */
function parsePeerCertificate<T>(kind: "DAC" | "PAI", der: Bytes, parse: (der: Bytes) => T): T {
    if (Bytes.of(der).byteLength === 0) {
        throw new DeviceAttestationError(
            DeviceAttestationCheck.CertificateUnparseable,
            `Device returned an empty ${kind} certificate`,
        );
    }
    return parsePeerValue(
        DeviceAttestationCheck.CertificateUnparseable,
        `Device returned a ${kind} certificate that cannot be parsed`,
        () => {
            try {
                return parse(der);
            } catch (cause) {
                if (cause instanceof CertificateProfileError) {
                    throw new DeviceAttestationError(
                        kind === "DAC"
                            ? DeviceAttestationCheck.DacFormatInvalid
                            : DeviceAttestationCheck.PaiFormatInvalid,
                        `Device returned a ${kind} certificate that violates the ${kind} profile: ${cause.message}`,
                        { cause },
                    );
                }
                throw cause;
            }
        },
    );
}

function idHex(id?: number) {
    return id === undefined ? "undefined" : `0x${Diagnostic.hex(id, 4).toUpperCase()}`;
}

function basicInformationValue(id?: number) {
    return id === undefined ? "(not reported by the device)" : idHex(id);
}

export namespace DeviceAttestationValidator {
    export interface Context {
        crypto: Crypto;
        attestationChallenge: Bytes;

        /**
         * DclCertificateService for PAA trust store, chain validation, revocation checks, and
         * CD signer lookup. When absent, DCL-dependent checks are skipped (PAA lookup, chain
         * verification, revocation) but local checks still run (nonce, signature, VendorID, CD fields),
         * and the CD signature is verified with the built-in CSA keys and the Matter test CD signer only.
         */
        dclCertificateService?: DclCertificateService;
    }

    export interface DeviceAttestationData {
        dac: Bytes;
        pai: Bytes;
        attestationElements: Bytes;
        attestationSignature: Bytes;
        attestationNonce: Bytes;
        /** BasicInformation VendorID; undefined when the device did not report it. */
        vendorId?: VendorId;

        /** BasicInformation ProductID; undefined when the device did not report it. */
        productId?: number;
    }

    /** Result of a successful validation, including any non-fatal findings. */
    export interface ValidationResult {
        dacPublicKey: ReturnType<typeof PublicKey>;
        findings: AttestationFinding[];
    }

    /**
     * Controls behavior when attestation findings occur.
     * - `true`: always proceed (warnings/info logged)
     * - `false`: reject on any finding
     * - `undefined`: backward-compatible accept with logging
     * - function: receives all findings; may
     *     - return `true` to proceed
     *     - return `false` to reject with the underlying error (the original
     *       {@link DeviceAttestationError} on hard-failure findings, or a fresh
     *       {@link CommissioningError} on collected-finding rejection)
     *     - return a `string` to reject with a new {@link CommissioningError} whose message is
     *       that string and whose `cause` is the underlying error
     *     - throw any error to reject by rethrowing that error verbatim (no wrapping)
     */
    export type OnAttestationFailure = boolean | ((findings: AttestationFinding[]) => MaybePromise<boolean | string>);

    /**
     * Validates device attestation per Matter spec Section 6.2.3.1.
     *
     * Local checks (nonce, signature, VendorID, CD fields) always run. DCL-dependent checks
     * (PAA trust store, chain verification, revocation) only run when dclCertificateService
     * is provided.
     *
     * Most error-level failures throw immediately via {@link DeviceAttestationError}. A small
     * set of recoverable error cases are collected in `findings` so the caller can decide via
     * `onFailure` whether to proceed: {@link DeviceAttestationCheck.TrustedAsTestCertificate}, and
     * {@link DeviceAttestationCheck.CertificationDeclarationFieldMismatch} when the CD does not match the
     * BasicInformation VendorID or ProductID the device reported, or the device did not report them.
     * Warning and info findings are always collected. When a hard failure stops validation, the findings collected
     * until then are in {@link DeviceAttestationError.precedingFindings}.
     */
    export async function validate(context: Context, data: DeviceAttestationData): Promise<ValidationResult> {
        const findings = new Array<AttestationFinding>();
        try {
            return { dacPublicKey: await validateCollecting(context, data, findings), findings };
        } catch (error) {
            if (error instanceof DeviceAttestationError) {
                error.precedingFindings.push(...findings);
            }
            throw error;
        }
    }

    async function validateCollecting(
        context: Context,
        data: DeviceAttestationData,
        findings: AttestationFinding[],
    ): Promise<ReturnType<typeof PublicKey>> {
        const { crypto, dclCertificateService } = context;

        // Step 1: Parse PAI and DAC from DER; the PAI goes first, as the CHIP SDK checks the PAI format first
        const pai = parsePeerCertificate("PAI", data.pai, der => Pai.fromAsn1(der));
        const dac = parsePeerCertificate("DAC", data.dac, der => Dac.fromAsn1(der));

        // === Local checks (always run, no DCL needed) ===

        // Step 4 (local part): VendorID matching — DAC vendorId must match PAI vendorId
        if (dac.cert.subject.vendorId !== pai.cert.subject.vendorId) {
            throw new DeviceAttestationError(
                DeviceAttestationCheck.VendorIdMismatch,
                `DAC vendorId ${idHex(dac.cert.subject.vendorId)} does not match PAI vendorId ${idHex(pai.cert.subject.vendorId)}`,
            );
        }

        if (data.attestationElements.byteLength > OPERATIONAL_CREDENTIALS_RESP_MAX) {
            throw new DeviceAttestationError(
                DeviceAttestationCheck.AttestationElementsTooLong,
                `Device returned attestation elements of ${data.attestationElements.byteLength} bytes, more than RESP_MAX of ${OPERATIONAL_CREDENTIALS_RESP_MAX}`,
            );
        }

        // Step 6: AttestationNonce match
        const attestationInfo = parsePeerValue(
            DeviceAttestationCheck.AttestationElementsUnparseable,
            "Device returned attestation elements that cannot be decoded",
            () => TlvAttestation.decode(data.attestationElements),
        );
        if (!Bytes.areEqual(attestationInfo.attestationNonce, data.attestationNonce)) {
            throw new DeviceAttestationError(
                DeviceAttestationCheck.AttestationNonceMismatch,
                "AttestationNonce in response does not match the nonce sent to the device",
            );
        }

        // Step 7: Attestation Signature verification
        const dacKey = dac.publicKey;
        if (dacKey.algorithm !== "ECDSA-P256") {
            throw new InternalError("A Dac admits only an EC P-256 key");
        }
        const dacPublicKey = dacKey.key;
        try {
            await crypto.verifyEcdsa(
                dacPublicKey,
                Bytes.concat(data.attestationElements, context.attestationChallenge),
                new EcdsaSignature(data.attestationSignature),
            );
        } catch {
            throw new DeviceAttestationError(
                DeviceAttestationCheck.AttestationSignatureInvalid,
                "Attestation signature verification failed against DAC public key",
            );
        }

        // === DCL-dependent checks (only when dclCertificateService is available) ===

        let paa: Paa | undefined;

        if (dclCertificateService === undefined) {
            findings.push({
                level: "warning",
                type: DeviceAttestationCheck.DclServiceUnavailable,
                message:
                    "DclCertificateService not available; skipping PAA trust store, chain, and revocation checks. " +
                    "Register DclCertificateService in the environment for full attestation.",
            });
        } else {
            // Step 2: PAA Trust Store lookup — probe both production and test scope
            const paiAkid = pai.cert.extensions.authorityKeyIdentifier;
            const paaMetadata = dclCertificateService.getCertificate(paiAkid, { considerTestCertificates: true });
            if (paaMetadata === undefined) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.PaaNotTrusted,
                    `PAA not found in trust store for authority key identifier ${Bytes.toHex(paiAkid)}`,
                );
            }

            if (!paaMetadata.isProduction && !dclCertificateService.acceptsTestCertificates) {
                findings.push({
                    level: "error",
                    type: DeviceAttestationCheck.TrustedAsTestCertificate,
                    message:
                        `PAA ${Bytes.toHex(paiAkid)} is a test/development certificate; ` +
                        `device presented a valid test attestation but production trust policy is in effect`,
                });
            }

            // Step 2b: Time-based trust store check (SHOULD per spec 6.2.3.1)
            if (paaMetadata.fetchedAt !== undefined) {
                const dacNotBeforeUnixMs = (dac.cert.notBefore + MATTER_EPOCH_OFFSET_S) * 1000;
                if (paaMetadata.fetchedAt > dacNotBeforeUnixMs) {
                    findings.push({
                        level: "info",
                        type: DeviceAttestationCheck.PaaTrustStoreTimeMismatch,
                        message:
                            `PAA was fetched at ${new Date(paaMetadata.fetchedAt).toISOString()} ` +
                            `which is after DAC notBefore ${new Date(dacNotBeforeUnixMs).toISOString()}; ` +
                            `cannot confirm PAA was in DCL when DAC was issued`,
                    });
                }
            }

            // Step 3: Certificate chain signature verification
            const paaDer = await dclCertificateService.getCertificateAsDer(paiAkid, { considerTestCertificates: true });
            paa = Paa.fromAsn1(paaDer);

            try {
                await pai.verifySignature(crypto, paa.publicKey);
            } catch (error) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificateChainInvalid,
                    `PAI signature verification failed: ${error}`,
                );
            }

            // Reading the key inside the try below would relabel its failure as a chain failure
            const paiPublicKey = parsePeerValue(
                DeviceAttestationCheck.CertificateUnparseable,
                "Device returned a PAI whose public key cannot be read",
                () => pai.publicKey,
            );

            const paaKeyAlgorithm = paa.publicKey.algorithm;
            if (!mayIssue(paaKeyAlgorithm, paiPublicKey.algorithm)) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificateChainInvalid,
                    `PAI key algorithm ${paiPublicKey.algorithm} is stronger than the ${paaKeyAlgorithm} of its PAA`,
                );
            }

            try {
                await dac.verifySignature(crypto, paiPublicKey);
            } catch (error) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificateChainInvalid,
                    `DAC signature verification failed: ${error}`,
                );
            }

            // Step 3b: Certificate validity at DAC's notBefore timestamp
            const dacNotBefore = dac.cert.notBefore;

            if (dacNotBefore < pai.cert.notBefore) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificateExpired,
                    `DAC notBefore (${dacNotBefore}) is before PAI notBefore (${pai.cert.notBefore})`,
                );
            }
            if (pai.cert.notAfter !== 0 && dacNotBefore > pai.cert.notAfter) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificateExpired,
                    `DAC notBefore (${dacNotBefore}) is after PAI notAfter (${pai.cert.notAfter})`,
                );
            }
            if (dacNotBefore < paa.cert.notBefore) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificateExpired,
                    `DAC notBefore (${dacNotBefore}) is before PAA notBefore (${paa.cert.notBefore})`,
                );
            }
            if (paa.cert.notAfter !== 0 && dacNotBefore > paa.cert.notAfter) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificateExpired,
                    `DAC notBefore (${dacNotBefore}) is after PAA notAfter (${paa.cert.notAfter})`,
                );
            }

            // Step 4 (DCL part): PAA VendorID matching
            const paaVendorId = paa.cert.subject.vendorId;
            if (paaVendorId !== undefined && paaVendorId !== pai.cert.subject.vendorId) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.VendorIdMismatch,
                    `PAA vendorId ${idHex(paaVendorId)} does not match PAI vendorId ${idHex(pai.cert.subject.vendorId)}`,
                );
            }

            // Step 5: Revocation check — composite key is (AKID, IssuerDN) per Matter Core §6.2.4.1
            const dacIssuerDnHex = dac.cert.issuerDer ? Bytes.toHex(dac.cert.issuerDer).toUpperCase() : undefined;
            if (
                await dclCertificateService.isRevoked(
                    dac.cert.extensions.authorityKeyIdentifier,
                    dac.cert.serialNumber,
                    dacIssuerDnHex,
                )
            ) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificateRevoked,
                    "Device Attestation Certificate has been revoked",
                );
            }

            const paiIssuerDnHex = pai.cert.issuerDer ? Bytes.toHex(pai.cert.issuerDer).toUpperCase() : undefined;
            if (await dclCertificateService.isRevoked(paiAkid, pai.cert.serialNumber, paiIssuerDnHex)) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificateRevoked,
                    "Product Attestation Intermediate certificate has been revoked",
                );
            }
        }

        // === Remaining local checks (CD validation) ===

        // Step 8: Certification Declaration signature verification
        const cd = parsePeerCertificationDeclaration(attestationInfo.declaration);
        const cdSignerSkidHex = Bytes.toHex(cd.signerSubjectKeyId);

        const cdSigner =
            dclCertificateService === undefined
                ? CdSigners.known(cd.signerSubjectKeyId)
                : await dclCertificateService.lookupCdSigner(cd.signerSubjectKeyId);
        if (cdSigner === undefined) {
            throw new DeviceAttestationError(
                DeviceAttestationCheck.CdSignerUnknown,
                `CD signer SKID ${cdSignerSkidHex} is not known to be a CD signer`,
            );
        }
        try {
            await crypto.verifyEcdsa(PublicKey(cdSigner.publicKey), cd.signedData, cd.signature);
        } catch {
            throw new DeviceAttestationError(
                DeviceAttestationCheck.CertificationDeclarationSignatureInvalid,
                "Certification Declaration signature verification failed",
            );
        }
        if (cdSigner.isTestSigner && dclCertificateService?.acceptsTestCertificates === false) {
            findings.push({
                level: "error",
                type: DeviceAttestationCheck.TrustedAsTestCertificate,
                message:
                    `CD is signed by the Matter test CD signer ${cdSignerSkidHex}; ` +
                    "the device presented a valid test attestation but production trust policy is in effect",
            });
        }

        // Step 9: Certification Declaration field validation (Matter spec Section 6.2.3.1)
        const cdContent = cd.content;

        if (cdContent.formatVersion !== CD_FORMAT_VERSION) {
            throw new DeviceAttestationError(
                DeviceAttestationCheck.CertificationDeclarationFormatInvalid,
                `CD format_version ${cdContent.formatVersion} is not ${CD_FORMAT_VERSION}`,
            );
        }

        // Reserved certification_type values are refused like CHIP does; the specification only marks them reserved
        const certType = cdContent.certificationType;
        if (certType > CertificationType.Official) {
            throw new DeviceAttestationError(
                DeviceAttestationCheck.CertificationDeclarationFormatInvalid,
                `CD certification_type ${certType} is a reserved value`,
            );
        }

        // § 6.3.1 allows a test-signed CD with certification_type 0; CHIP also accepts provisional, so only official fails
        if (certType === CertificationType.Official && cdSigner.isTestSigner) {
            throw new DeviceAttestationError(
                DeviceAttestationCheck.OfficialCdSignedByTestSigner,
                "CD with certification_type=2 (official) is signed by the Matter test CD signer",
            );
        }

        if (certType === CertificationType.Provisional) {
            findings.push({
                level: "warning",
                type: DeviceAttestationCheck.CertificationTypeProvisional,
                message: "Certification Declaration has certification_type=1 (provisional)",
            });
        } else if (certType === CertificationType.Test) {
            findings.push({
                level: "info",
                type: DeviceAttestationCheck.CertificationTypeTest,
                message: "Certification Declaration has certification_type=0 (test)",
            });
        }

        // TODO: certificate_id SHOULD be checked against DCL DeviceSoftwareCompliance (spec 6.2.3.1)
        // Not yet implemented — will emit CertificateIdNotVerified finding once DCL lookup is available.

        // vendor_id SHALL match BasicInformation VendorID
        if (cdContent.vendorId !== data.vendorId) {
            findings.push({
                level: "error",
                type: DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                message: `CD vendor_id ${idHex(cdContent.vendorId)} does not match BasicInformation VendorID ${basicInformationValue(data.vendorId)}`,
            });
        }

        // product_id_array SHALL contain BasicInformation ProductID
        if (cdContent.produceIdArray.every(id => id !== data.productId)) {
            findings.push({
                level: "error",
                type: DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                message: `CD product_id_array [${cdContent.produceIdArray.map(idHex).join(", ")}] does not contain BasicInformation ProductID ${basicInformationValue(data.productId)}`,
            });
        }

        // CD SHALL contain both or neither of dac_origin_vendor_id and dac_origin_product_id
        const hasDacOriginVid = cdContent.dacOriginVendorId !== undefined;
        const hasDacOriginPid = cdContent.dacOriginProductId !== undefined;
        if (hasDacOriginVid !== hasDacOriginPid) {
            throw new DeviceAttestationError(
                DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                "CD has only one of dac_origin_vendor_id and dac_origin_product_id",
            );
        }

        if (hasDacOriginVid && hasDacOriginPid) {
            // If BOTH dac_origin fields present: validate against dac_origin values
            if (dac.cert.subject.vendorId !== cdContent.dacOriginVendorId) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                    `DAC vendorId ${idHex(dac.cert.subject.vendorId)} does not match CD dac_origin_vendor_id ${idHex(cdContent.dacOriginVendorId)}`,
                );
            }
            if (pai.cert.subject.vendorId !== cdContent.dacOriginVendorId) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                    `PAI vendorId ${idHex(pai.cert.subject.vendorId)} does not match CD dac_origin_vendor_id ${idHex(cdContent.dacOriginVendorId)}`,
                );
            }
            const dacProductId = dac.cert.subject.productId;
            if (dacProductId !== undefined && dacProductId !== cdContent.dacOriginProductId) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                    `DAC productId ${idHex(dacProductId)} does not match CD dac_origin_product_id ${idHex(cdContent.dacOriginProductId)}`,
                );
            }
            const paiProductId = pai.cert.subject.productId;
            if (paiProductId !== undefined && paiProductId !== cdContent.dacOriginProductId) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                    `PAI productId ${idHex(paiProductId)} does not match CD dac_origin_product_id ${idHex(cdContent.dacOriginProductId)}`,
                );
            }
        } else {
            // NEITHER dac_origin fields: validate against vendor_id / product_id_array
            if (dac.cert.subject.vendorId !== cdContent.vendorId) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                    `DAC vendorId ${idHex(dac.cert.subject.vendorId)} does not match CD vendor_id ${idHex(cdContent.vendorId)}`,
                );
            }
            if (pai.cert.subject.vendorId !== cdContent.vendorId) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                    `PAI vendorId ${idHex(pai.cert.subject.vendorId)} does not match CD vendor_id ${idHex(cdContent.vendorId)}`,
                );
            }
            const dacProductId = dac.cert.subject.productId;
            if (dacProductId !== undefined && !cdContent.produceIdArray.includes(dacProductId)) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                    `DAC productId ${idHex(dacProductId)} not found in CD product_id_array [${cdContent.produceIdArray.map(idHex).join(", ")}]`,
                );
            }
            const paiProductId = pai.cert.subject.productId;
            if (paiProductId !== undefined && !cdContent.produceIdArray.includes(paiProductId)) {
                throw new DeviceAttestationError(
                    DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                    `PAI productId ${idHex(paiProductId)} not found in CD product_id_array [${cdContent.produceIdArray.map(idHex).join(", ")}]`,
                );
            }
        }

        // authorized_paa_list needs PAA from DCL
        if (cdContent.authorizedPaaList !== undefined) {
            if (paa !== undefined) {
                const paaSki = paa.cert.extensions.subjectKeyIdentifier;
                const found = cdContent.authorizedPaaList.some(entry => Bytes.areEqual(entry, paaSki));
                if (!found) {
                    throw new DeviceAttestationError(
                        DeviceAttestationCheck.CertificationDeclarationFieldMismatch,
                        "PAA subject key identifier not in CD authorized_paa_list",
                    );
                }
            } else {
                findings.push({
                    level: "warning",
                    type: DeviceAttestationCheck.DclServiceUnavailable,
                    message: "CD has authorized_paa_list but cannot verify without DCL service",
                });
            }
        }

        // Step 10: Firmware information (spec 6.3.2)
        // Commissioners MAY validate firmware_information against DCL DeviceSoftwareCompliance
        // to confirm the firmware is authorized and not revoked. The bytes are compared as an
        // opaque value against the expected firmware info for this CD's certificate_id + version.
        // TODO: When DCL DeviceSoftwareCompliance API is implemented (same as certificate_id),
        //       compare attestationInfo.firmwareInfo bytes against expected value and emit a
        //       FirmwareInfoMismatch warning finding on mismatch. Validation is MAY per spec.

        return dacPublicKey;
    }
}
