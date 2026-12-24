/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SemanticNamespaceElement, SemanticTagElement } from "../index.js";
import type { AnyValueElement } from "./AnyValueElement.js";
import type { BaseElement } from "./BaseElement.js";
import type { ClusterElement } from "./ClusterElement.js";
import type { DeviceTypeElement } from "./DeviceTypeElement.js";
import type { EndpointElement } from "./EndpointElement.js";
import type { FabricElement } from "./FabricElement.js";
import type { MatterElement } from "./MatterElement.js";
import type { NodeElement } from "./NodeElement.js";
import type { RequirementElement } from "./RequirementElement.js";

/**
 * Any Matter element.
 */
export type AnyElement =
    | AnyValueElement
    | ClusterElement
    | DeviceTypeElement
    | RequirementElement
    | EndpointElement
    | FabricElement
    | NodeElement
    | SemanticTagElement
    | SemanticNamespaceElement
    | MatterElement;

export namespace AnyElement {
    /**
     * General definition for an element factory function.
     */
    export interface Type<T = BaseElement> {
        (definition: T): AnyElement;
        Tag: string;
    }
}
