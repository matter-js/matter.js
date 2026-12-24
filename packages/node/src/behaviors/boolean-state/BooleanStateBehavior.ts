/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/*** THIS FILE IS GENERATED, DO NOT EDIT ***/

import { BooleanState } from "@matter/types/clusters/boolean-state";
import { ClusterBehavior } from "../../behavior/cluster/ClusterBehavior.js";
import type { Identity } from "@matter/general";

/**
 * BooleanStateBehavior is the base class for objects that support interaction with {@link BooleanState.Cluster}.
 *
 * This class does not have optional features of BooleanState.Cluster enabled. You can enable additional features using
 * BooleanStateBehavior.with.
 */
export const BooleanStateBehaviorConstructor = ClusterBehavior.for(BooleanState);

export interface BooleanStateBehaviorConstructor extends Identity<typeof BooleanStateBehaviorConstructor> {}
export const BooleanStateBehavior: BooleanStateBehaviorConstructor = BooleanStateBehaviorConstructor;
export interface BooleanStateBehavior extends InstanceType<BooleanStateBehaviorConstructor> {}
export namespace BooleanStateBehavior { export interface State extends InstanceType<typeof BooleanStateBehavior.State> {} }
