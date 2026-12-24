/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Bytes, CertificateError, type Crypto, Diagnostic, PublicKey } from "@matter/general";
import { CaseAuthenticatedTag, FabricId, NodeId } from "@matter/types";
import { Certificate } from "./Certificate.js";
import { OperationalCertificate } from "./definitions/operational.js";
import { DistinguishedName } from "./DistinguishedName.js";
import { Icac } from "./Icac.js";
import { OperationalBase } from "./OperationalBase.js";
import { Rcac } from "./Rcac.js";

/**
 * Thrown when the matter-node-id of a NOC is outside the Operational Node ID range.
 *
 * @see {@link MatterSpecification.v161.Core} § 11.18.6.7.1
 */
export class OperationalNodeIdError extends CertificateError {}

/** key-purpose-id of serverAuth, @see {@link MatterSpecification.v161.Core} § 6.5.11.3 */
const KEY_PURPOSE_SERVER_AUTH = 1;

export class Noc extends OperationalBase<OperationalCertificate.Noc> {
    /** Construct the class from a Tlv version of the certificate */
    static fromTlv(tlv: Bytes) {
        Noc.assertTlvSize(tlv);
        return new Noc(OperationalCertificate.TlvNoc.decode(tlv));
    }

    /**
     * Verify a NOC and its optional ICAC against a root certificate, all in Matter TLV form.  An empty ICAC counts as
     * none.  Returns the decoded NOC and the certificate that signed it.
     *
     * Throws {@link CertificateError} when the certificates do not fit each other and `CryptoVerifyError` when a
     * signature is wrong.  A malformed certificate throws its decoding error.
     *
     * @see {@link MatterSpecification.v161.Core} § 6.5
     */
    static async verifyChain(crypto: Crypto, rootCert: Bytes, noc: Bytes, icac?: Bytes) {
        const root = Rcac.fromTlv(rootCert);
        const ica = icac !== undefined && icac.byteLength > 0 ? Icac.fromTlv(icac) : undefined;
        if (ica !== undefined) {
            await ica.verify(crypto, root);
        }
        const nocCert = Noc.fromTlv(noc);
        const signer = await nocCert.verify(crypto, root, ica);
        return { noc: nocCert, signer };
    }

    /** Construct the class from an ASN.1/DER encoded certificate */
    static fromAsn1(asn1: Bytes) {
        const cert = Certificate.parseAsn1Certificate(asn1);
        return new Noc(cert as OperationalCertificate.Noc);
    }

    /** Validates all basic certificate fields on construction. */
    protected validateFields() {
        const {
            issuer: { icacId, rcacId },
            extensions: {
                basicConstraints: { isCa },
            },
        } = this.cert;
        if (icacId === undefined && rcacId === undefined) {
            throw new CertificateError("Issuer RCAC or ICAC ID must be defined for an operational certificate.");
        }
        if (isCa) {
            throw new CertificateError("Node operational certificate must not be a CA.");
        }
    }

    /**
     * Encodes the certificate with the signature as Matter Tlv.
     * If the certificate is not signed, it throws a CertificateError.
     */
    asSignedTlv() {
        return OperationalCertificate.TlvNoc.encode({ ...this.cert, signature: this.signature.bytes });
    }

    /**
     * Verify requirements a Matter Node Operational certificate must fulfill.
     * Rules for this are listed in @see {@link MatterSpecification.v161.Core} §6.5.x
     */
    async verify(crypto: Crypto, root: Rcac, ica?: Icac) {
        this.generalVerify();

        const {
            subject,
            extensions: { extendedKeyUsage, subjectKeyIdentifier, authorityKeyIdentifier },
        } = this.cert;
        const { nodeId, fabricId, caseAuthenticatedTags } = subject;
        const {
            subject: { fabricId: rootFabricId },
        } = root.cert;
        const {
            subject: { fabricId: icaFabricId },
        } = ica?.cert ?? { subject: {} };

        // The subject DN SHALL encode exactly one matter-node-id attribute.
        if (nodeId === undefined) {
            throw new CertificateError(`Invalid nodeId in NoC certificate: ${Diagnostic.json(nodeId)}`);
        }
        // The matter-node-id attribute’s value SHALL be in the Operational Node ID
        if (!NodeId.isOperationalNodeId(nodeId)) {
            throw new OperationalNodeIdError(`Invalid nodeId in NoC certificate: ${Diagnostic.json(nodeId)}`);
        }

        // The subject DN SHALL encode exactly one matter-fabric-id attribute.
        if (fabricId === undefined) {
            throw new CertificateError(`Invalid fabricId in NoC certificate: ${Diagnostic.json(fabricId)}`);
        }
        // The matter-fabric-id attribute’s value SHALL NOT be 0
        if (fabricId === FabricId(0)) {
            throw new CertificateError(`Invalid fabricId in NoC certificate: ${Diagnostic.json(fabricId)}`);
        }

        // The subject DN SHALL NOT encode any matter-icac-id attribute.
        if ("icacId" in subject) {
            throw new CertificateError(`Noc certificate must not contain an icacId.`);
        }

        // The subject DN SHALL NOT encode any matter-rcac-id attribute.
        if ("rcacId" in subject) {
            throw new CertificateError(`Noc certificate must not contain an rcacId.`);
        }

        // The subject DN SHALL NOT encode any matter-vvs-id attribute.
        if ("vvsId" in subject) {
            throw new CertificateError(`Noc certificate must not contain a vvsId.`);
        }

        // The subject DN MAY encode at most three matter-noc-cat attributes.
        if (caseAuthenticatedTags !== undefined) {
            CaseAuthenticatedTag.validateNocTagList(caseAuthenticatedTags); // throws ValidationError
        }

        // When any matter-fabric-id attributes are present in either the Matter Root CA Certificate or the Matter ICA
        // Certificate, the value SHALL match the one present in the Matter Node Operational Certificate (NOC) within
        // the same certificate chain.
        if (rootFabricId !== undefined && rootFabricId !== fabricId) {
            throw new CertificateError(
                `FabricId in NoC certificate does not match the fabricId in the parent certificate. ${Diagnostic.json(
                    rootFabricId,
                )} !== ${Diagnostic.json(fabricId)}`,
            );
        }
        if (icaFabricId !== undefined && icaFabricId !== fabricId) {
            throw new CertificateError(
                `FabricId in NoC certificate does not match the fabricId in the parent certificate. ${Diagnostic.json(
                    icaFabricId,
                )} !== ${Diagnostic.json(fabricId)}`,
            );
        }

        // The basic constraints extension SHALL be encoded with is-ca set to false.
        if (this.cert.extensions.basicConstraints.isCa) {
            throw new CertificateError(`Noc certificate must not have isCa set to true.`);
        }

        // The key usage extension SHALL be encoded with exactly one flag: digitalSignature.
        // CHIP accepts additional flags and only requires digitalSignature, so matter.js does the same.
        if (!this.cert.extensions.keyUsage.digitalSignature) {
            throw new CertificateError(`Noc certificate must have keyUsage set to digitalSignature.`);
        }

        // The extended key usage extension SHALL be encoded with exactly two key-purpose-id values: serverAuth and clientAuth.
        // CHIP requires only serverAuth and accepts other purposes (FabricTable.cpp, CASESession.cpp), so matter.js
        // does the same. CHIP's NOC chain check for VID verification requires clientAuth instead
        // (jcm/VendorIdVerificationClient.cpp).
        if (extendedKeyUsage === undefined || !extendedKeyUsage.includes(KEY_PURPOSE_SERVER_AUTH)) {
            throw new CertificateError(
                `Noc certificate must have extendedKeyUsage with serverAuth: ${Diagnostic.json(extendedKeyUsage)}`,
            );
        }

        // The subject key identifier extension SHALL be present and 160 bit long.
        if (subjectKeyIdentifier === undefined) {
            throw new CertificateError(`Noc certificate must have subjectKeyIdentifier set.`);
        }
        if (subjectKeyIdentifier.byteLength !== 20) {
            throw new CertificateError(`Noc certificate subjectKeyIdentifier must be 160 bit.`);
        }

        // The authority key identifier extension SHALL be present and 160 bit long.
        if (authorityKeyIdentifier === undefined) {
            throw new CertificateError(`Noc certificate must have authorityKeyIdentifier set.`);
        }
        if (authorityKeyIdentifier.byteLength !== 20) {
            throw new CertificateError(`Noc certificate authorityKeyIdentifier must be 160 bit.`);
        }

        const keyMatches = [root, ica].filter(
            (candidate): candidate is Rcac | Icac =>
                candidate !== undefined &&
                Bytes.areEqual(authorityKeyIdentifier, candidate.cert.extensions.subjectKeyIdentifier),
        );
        if (keyMatches.length === 0) {
            throw new CertificateError(
                `Noc certificate authorityKeyIdentifier must be equal to Root/Ica subjectKeyIdentifier.`,
            );
        }

        // Like the CHIP SDK, select the signer by key identifier and subject DN: a root and an ICAC may share a key
        const issuer = keyMatches.find(candidate =>
            DistinguishedName.areEqual(this.cert.issuer, candidate.cert.subject),
        );
        if (issuer === undefined) {
            throw new CertificateError(
                `Noc certificate issuer must be equal to the subject of the Root/Ica certificate with its authorityKeyIdentifier.`,
            );
        }

        await crypto.verifyEcdsa(PublicKey(issuer.cert.ellipticCurvePublicKey), this.asUnsignedDer(), this.signature);
        return issuer;
    }
}
