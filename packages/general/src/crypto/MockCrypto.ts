/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Logger } from "#log/Logger.js";
import { ImplementationError } from "#MatterError.js";
import { Bytes } from "#util/Bytes.js";
import { asError } from "#util/Error.js";
import { type Crypto, ec } from "./Crypto.js";
import { CurveType, Key, KeyType, type PrivateKey } from "./Key.js";
import { NodeJsStyleCrypto } from "./NodeJsStyleCrypto.js";
import { StandardCrypto } from "./StandardCrypto.js";

const logger = Logger.get("MockCrypto");

/**
 * WARNING: ONLY FOR USE IN PROTECTED TESTING ENVIRONMENTS WHERE SECURITY IS NOT A CONCERN
 *
 * A {@link Crypto} with sources of entropy replaced to produce stable values based on an input index.
 *
 * This is useful in testing environments where Matter logic is difficult to test with true entropy.
 *
 * Depending on implementation some methods may need further mocking to remove entropy entirely.  Mocking is sufficient
 * for current testing purposes.
 */
export interface MockCrypto extends Crypto {
    /**
     * The index of the random space.  May be modified to adjust computations going forward.
     */
    index: number;

    /**
     * Control whether the implementation supplies normal randomness (false by default).
     */
    entropic: boolean;
}

let defaultImplementation: (new () => Crypto) | undefined;

/**
 * The implementation a mock should wrap: whichever serves this runtime.
 *
 * Where the Node.js-style implementation is not the default, the standard one is chosen only once it has
 * constructed, because a runtime offering incomplete Web Crypto cannot supply it at all.
 */
function implementationForRuntime() {
    if (defaultImplementation !== undefined) {
        return defaultImplementation;
    }

    if (NodeJsStyleCrypto.providesDefault) {
        return (defaultImplementation = NodeJsStyleCrypto);
    }

    try {
        new StandardCrypto();
        return (defaultImplementation = StandardCrypto);
    } catch (error) {
        // Nothing to fall back to, and the error names the primitive this runtime lacks
        if (NodeJsStyleCrypto.detectedCrypto === undefined) {
            throw error;
        }

        logger.error(
            "Mocking a Node.js-style crypto that cannot serve Matter, because standard crypto did not load:" +
                ` ${asError(error).message}`,
        );
        return (defaultImplementation = NodeJsStyleCrypto);
    }
}

export function MockCrypto(index: number = 0x80, implementation: new () => Crypto = implementationForRuntime()) {
    if (index < 0 || index > 255) {
        throw new ImplementationError(`Index for stable crypto must be 0-255`);
    }

    const crypto = new implementation();

    const { randomBytes, createKeyPair } = crypto;

    // Use a single PBKDF2 iteration to avoid ~200ms of real idle time per call waiting on libuv's thread pool.
    // Both sides derive the same key so protocol correctness is preserved.
    const origCreatePbkdf2Key = crypto.createPbkdf2Key;
    crypto.createPbkdf2Key = function (secret: Bytes, salt: Bytes, _iteration: number, keyLength: number) {
        return origCreatePbkdf2Key.call(crypto, secret, salt, 1, keyLength);
    } as typeof crypto.createPbkdf2Key;

    Object.defineProperties(crypto, {
        index: {
            get() {
                return index;
            },

            set(newIndex: number) {
                index = newIndex % 256;
            },
        },

        entropic: {
            get() {
                return crypto.randomBytes === randomBytes;
            },

            set(entropic: boolean) {
                if (entropic) {
                    crypto.randomBytes = randomBytes;
                    crypto.createKeyPair = createKeyPair;
                } else {
                    disableEntropy();
                }
            },
        },
    });

    disableEntropy();

    return crypto as MockCrypto;

    function disableEntropy() {
        // Create random data consisting of index repeated
        crypto.randomBytes = function getRandomDataNONENTROPIC(length) {
            const result = new Uint8Array(length);
            result.fill(index);
            return result;
        };

        // Ensure EC key generation uses our own "entropy" source rather than the platform's
        crypto.createKeyPair = function getRandomDataNONENTROPIC() {
            const privateBits = ec.mapHashToField(Bytes.of(crypto.randomBytes(48)), ec.p256.Point.CURVE().n);
            return Key({
                kty: KeyType.EC,
                crv: CurveType.p256,
                privateBits,
            }) as PrivateKey;
        };
    }
}
