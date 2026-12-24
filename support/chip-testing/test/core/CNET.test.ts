/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

describe("CNET", () => {
    chip("CNET/*").exclude(
        // Has a PICS function but no endpoint matcher, so it does not skip itself when Wi-Fi is not relevant
        "CNET/4.23",

        // Checks its Wi-Fi PIXIT values in setup, before the endpoint matcher can skip it
        "CNET/4.11.provisional",

        // Registered below with the endpoint their matcher requires
        "CNET/4.1",
        "CNET/4.9",
        "CNET/4.15",
        "CNET/4.16",
        "CNET/4.25",
        "CNET/4.26",
        "CNET/4.27",
        "CNET/4.29",
    );

    // Wi-Fi, Thread and per-device credentials, which our subjects do not support, so these skip themselves once their
    // endpoint matcher has an endpoint to check
    chip("CNET/4.1", "CNET/4.9", "CNET/4.15", "CNET/4.16", "CNET/4.25", "CNET/4.26", "CNET/4.27", "CNET/4.29").args(
        "--endpoint",
        "0",
    );
});
