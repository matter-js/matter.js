/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ElementTag } from "../common/index.js";
import type { Mei } from "../common/Mei.js";
import type { BaseElement } from "./BaseElement.js";
import { ValueElement } from "./ValueElement.js";

/**
 * A command describes a remote procedure call.
 */
export interface CommandElement extends ValueElement {
    id: Mei;
    tag: `${CommandElement.Tag}`;

    // Direction is required but we handling missing direction in validation
    direction?: `${CommandElement.Direction}`;

    response?: string;
}

export function CommandElement(definition: CommandElement.Properties, ...children: ValueElement[]) {
    return ValueElement(CommandElement.Tag, definition, children) as CommandElement;
}

export namespace CommandElement {
    export type Tag = ElementTag.Command;
    export const Tag = ElementTag.Command;
    export type Properties = BaseElement.Properties<CommandElement>;

    /**
     * Sentinel ID for non-Matter commands that should be invisible to the Matter protocol layer.
     */
    export const NO_ID = -1;

    /**
     * Indicates request vs response command.
     */
    export enum Direction {
        Request = "request",
        Response = "response",
    }
}
