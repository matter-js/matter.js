/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Read } from "#action/request/Read.js";
import type { ClientRequest } from "./ClientRequest.js";

export interface ClientRead extends Read, ClientRequest {
    /**
     * Set to true to skip the automatic data version injection, so the response also includes clusters whose data
     * version the client already knows.
     */
    includeKnownVersions?: boolean;
}
