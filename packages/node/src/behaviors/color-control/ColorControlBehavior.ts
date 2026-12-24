/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/*** THIS FILE IS GENERATED, DO NOT EDIT ***/

import { ColorControl } from "@matter/types/clusters/color-control";
import { ClusterBehavior } from "../../behavior/cluster/ClusterBehavior.js";
import type { Identity } from "@matter/general";

/**
 * ColorControlBehavior is the base class for objects that support interaction with {@link ColorControl.Cluster}.
 *
 * This class does not have optional features of ColorControl.Cluster enabled. You can enable additional features using
 * ColorControlBehavior.with.
 */
export const ColorControlBehaviorConstructor = ClusterBehavior.for(ColorControl);

export interface ColorControlBehaviorConstructor extends Identity<typeof ColorControlBehaviorConstructor> {}
export const ColorControlBehavior: ColorControlBehaviorConstructor = ColorControlBehaviorConstructor;
export interface ColorControlBehavior extends InstanceType<ColorControlBehaviorConstructor> {}
export namespace ColorControlBehavior { export interface State extends InstanceType<typeof ColorControlBehavior.State> {} }
