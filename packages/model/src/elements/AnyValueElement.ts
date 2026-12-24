/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AttributeElement } from "./AttributeElement.js";
import type { CommandElement } from "./CommandElement.js";
import type { DatatypeElement } from "./DatatypeElement.js";
import type { EventElement } from "./EventElement.js";
import type { FieldElement } from "./FieldElement.js";

/**
 * All Matter data elements.
 */
export type AnyValueElement = AttributeElement | CommandElement | EventElement | FieldElement | DatatypeElement;
