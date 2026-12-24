/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

const initializers = Array<{ setup: () => void; kind: Boot.Kind }>();

/**
 * Utility for managing singleton state.  This is primarily for testing but may be used for any purpose that requires
 * a global reset of the process.
 */
export namespace Boot {
    /**
     * Invoke a callback immediately and on reboot.
     */
    export function init(setup: () => void, kind: Boot.Kind = "platform") {
        initializers.push({ setup, kind });
        setup();
    }

    /**
     * Invoke boot callbacks in the order they were registered.  This signals singletons to revert to "first loaded"
     * state.
     *
     * A "platform" reboot (the default) invokes every callback.  A "state" reboot invokes only the callbacks registered
     * with kind "state".
     */
    export function reboot(kind: Boot.Kind = "platform") {
        for (const initializer of initializers) {
            if (kind === "state" && initializer.kind === "platform") {
                continue;
            }

            initializer.setup();
        }
    }

    /**
     * Kind of boot.
     *
     * "platform" resets singletons and state.  "state" resets state only.
     */
    export type Kind = "platform" | "state";
}

if (typeof MatterHooks !== "undefined") {
    MatterHooks?.bootSetup(Boot);
}
