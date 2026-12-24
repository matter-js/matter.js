/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Behavior } from "#behavior/Behavior.js";
import { EndpointInitializer } from "#endpoint/properties/EndpointInitializer.js";
import { ServerEndpointInitializer } from "#node/server/ServerEndpointInitializer.js";
import type { ServerNode } from "#node/ServerNode.js";
import {
    AppAddress,
    Crypto,
    CurveType,
    DatafileRoot,
    Diagnostic,
    ImplementationError,
    InternalError,
    Key,
    KeyType,
    Logger,
    X509,
    X520,
    X962,
} from "@matter/general";
import { DatatypeModel, FieldElement } from "@matter/model";
import type { RemoteInterface } from "./RemoteInterface.js";

const logger = Logger.get("RemoteServer");

/**
 * Base class for {@link Behavior}s that enable remote access to a {@link ServerNode} via a non-Matter API.
 *
 * Each protocol supported by Matter.js implements a subclass of {@link RemoteServer} and {@link RemoteInterface}.
 *
 * The {@link RemoteServer} provides a convenient interface for adding a protocol to a {@link ServerNode}.  The The
 * {@link RemoteInterface} implements the actual protocol.
 *
 * For greater control you may instantiate and manage {@link RemoteInterface} separately from {@link RemoteServer}. To
 * implement your own protocol you may extend the server implementations provided by matter.js, or create a new protocol
 * implementation by subclassing {@link RemoteInterface} yourself.
 */
export abstract class RemoteServer extends Behavior {
    static override readonly early = true;

    static interfaceType: RemoteInterface.Type;

    declare internal: RemoteServer.Internal;
    declare readonly state: RemoteServer.State;

    override async initialize() {
        if (this.state.key === undefined) {
            this.state.key = await this.#createKey();
        }

        if (this.state.certificate === undefined) {
            this.state.certificate = await this.#createCertificate(this.state.key);
        }

        if (!(this.env.get(EndpointInitializer) instanceof ServerEndpointInitializer)) {
            throw new ImplementationError("Remote server is not installed in a ServerNode");
        }

        this.reactTo((this.endpoint as ServerNode).lifecycle.online, this.#start);
        this.reactTo((this.endpoint as ServerNode).lifecycle.offline, this.#onOffline);

        // If configured to allow interfaces when offline, we must manually ensure we aren't active during node
        // destruction
        this.reactTo((this.endpoint as ServerNode).lifecycle.destroying, this.#stop);

        if (this.state.allowOfflineUse) {
            await this.#start();
        }
    }

    override [Symbol.asyncDispose]() {
        return this.#stop();
    }

    async #start() {
        if (!this.state.enabled || this.internal.interface) {
            return;
        }

        const interfaceType = (this.constructor as typeof RemoteServer).interfaceType;
        if (typeof (interfaceType as any) !== "function") {
            throw new InternalError(`Remote server ${this.constructor.name} does not define a remote interface`);
        }

        // Replace {node} token and resolve relative unix socket paths against DatafileRoot
        let addressStr = this.state.address.replace(/\{node\}/g, (this.endpoint as ServerNode).id);
        const address = new AppAddress(addressStr);
        const { transport } = address;
        if (transport.kind === "unix" && !transport.path.startsWith("/")) {
            const root = this.env.has(DatafileRoot) ? this.env.get(DatafileRoot) : undefined;
            if (root) {
                const absolutePath = `${root.path}/${transport.path}`;
                address.hostname = encodeURIComponent(absolutePath);
                this.internal.lock = await root.lock();
            }
        }

        const { key, certificate } = this.state;
        const intf = await interfaceType.create({
            node: this.endpoint as ServerNode,
            address,
            key,
            certificate,
        });

        this.internal.interface = intf;

        logger.info("Listening on", Diagnostic.strong(intf.address));
    }

    async #stop() {
        const { interface: intf, lock } = this.internal;
        if (!intf) {
            return;
        }

        this.internal.interface = undefined;
        await intf.close();

        if (lock) {
            this.internal.lock = undefined;
            await lock.close();
        }
    }

    async #onOffline() {
        if (!this.state.allowOfflineUse) {
            await this.#stop();
        }
    }

    static override readonly schema = new DatatypeModel(
        {
            name: "ApiState",
            type: "struct",
        },

        FieldElement({ name: "address", type: "string" }),
        FieldElement({ name: "enabled", type: "bool" }),
        FieldElement({ name: "allowOfflineUse", type: "bool" }),
        FieldElement({ name: "certificate", type: "string" }),
        FieldElement({ name: "key", type: "string" }),
    );

    async #createKey() {
        const key = await this.env.get(Crypto).createKeyPair();
        if (key.pem === undefined) {
            throw new InternalError("PEM form of new private key is missing");
        }
        return key.pem;
    }

    async #createCertificate(pkcs8: string) {
        const crypto = this.env.get(Crypto);
        const key = Key({ pem: pkcs8, kty: KeyType.EC, crv: CurveType.p256 });
        const notBefore = new Date();
        const notAfter = new Date();
        notAfter.setFullYear(notAfter.getFullYear() + 10);
        const unsigned: X509.UnsignedCertificate = {
            serialNumber: crypto.randomBytes(20),
            subject: { commonName: X520.CommonName("localhost") },
            validity: {
                notBefore,
                notAfter,
            },
            issuer: { commonName: X520.CommonName("matter.js") },
            extensions: {
                basicConstraints: {
                    isCa: true,
                },
            },
            signatureAlgorithm: X962.EcdsaWithSHA256,
            publicKey: X962.PublicKeyEcPrime256v1(key.publicBits!),
        };
        const certificate = await X509.sign(this.env.get(Crypto), key, unsigned);
        return X509.certificateToPem(certificate);
    }
}

export namespace RemoteServer {
    export class Internal {
        interface?: RemoteInterface;
        lock?: DatafileRoot.Lock;
    }

    export class State {
        /**
         * The public address at which the service endpoint is accessible.
         *
         * The address is a URL.  See subclasses for supported protocols.  An "s" suffix indicates standard TLS support.
         * The "+unix" suffix indicates that the hostname is a URL encoded path to a UNIX socket.  The socket path may
         * be absolute or relative to the node's storage root.
         *
         * The path portion of the URL generally acts as a namespace prefix for the relevant protocol implementation.
         * Matter.js replaces the special token `{node}` in the URL with the {@link ServerNode.id}.  This allows for
         * multiple nodes to participate in a protocol in separate namespaces.
         */
        address = "";

        /**
         * Set to false to disable this service.
         */
        enabled = true;

        /**
         * By default the HTTP endpoint is available as soon as the {@link Node} initializes.
         *
         * If you set this to false, the HTTP endpoint is only available when the {@link Node}'s Matter networking is
         * also online.
         */
        allowOfflineUse = true;

        /**
         * Certificate for encrypted endpoints in PEM format.
         */
        certificate?: string;

        /**
         * Private key for encrypted endpoints in PEM format.
         */
        key?: string;
    }
}
