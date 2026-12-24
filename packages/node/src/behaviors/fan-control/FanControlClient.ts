/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/*** THIS FILE IS GENERATED, DO NOT EDIT ***/

import { FanControl } from "@matter/types/clusters/fan-control";
import { ClientBehavior } from "../../behavior/cluster/ClientBehavior.js";
import type { Identity } from "@matter/general";

export const FanControlClientConstructor = ClientBehavior(FanControl);
export interface FanControlClient extends InstanceType<typeof FanControlClientConstructor> {}
export interface FanControlClientConstructor extends Identity<typeof FanControlClientConstructor> {}
export const FanControlClient: FanControlClientConstructor = FanControlClientConstructor;
