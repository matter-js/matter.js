/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/*** THIS FILE IS GENERATED, DO NOT EDIT ***/

import { AmbientContextSensing } from "@matter/types/clusters/ambient-context-sensing";
import { ClusterBehavior } from "../../behavior/cluster/ClusterBehavior.js";
import type { Identity } from "@matter/general";

/**
 * AmbientContextSensingBehavior is the base class for objects that support interaction with
 * {@link AmbientContextSensing.Cluster}.
 *
 * This class does not have optional features of AmbientContextSensing.Cluster enabled. You can enable additional
 * features using AmbientContextSensingBehavior.with.
 */
export const AmbientContextSensingBehaviorConstructor = ClusterBehavior.for(AmbientContextSensing);

export interface AmbientContextSensingBehaviorConstructor extends Identity<typeof AmbientContextSensingBehaviorConstructor> {}
export const AmbientContextSensingBehavior: AmbientContextSensingBehaviorConstructor = AmbientContextSensingBehaviorConstructor;
export interface AmbientContextSensingBehavior extends InstanceType<AmbientContextSensingBehaviorConstructor> {}
export namespace AmbientContextSensingBehavior {
    export interface State extends InstanceType<typeof AmbientContextSensingBehavior.State> {}
}
