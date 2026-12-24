/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/*** THIS FILE IS GENERATED, DO NOT EDIT ***/

import { DishwasherAlarm } from "@matter/types/clusters/dishwasher-alarm";
import { ClientBehavior } from "../../behavior/cluster/ClientBehavior.js";
import type { Identity } from "@matter/general";

export const DishwasherAlarmClientConstructor = ClientBehavior(DishwasherAlarm);
export interface DishwasherAlarmClient extends InstanceType<typeof DishwasherAlarmClientConstructor> {}
export interface DishwasherAlarmClientConstructor extends Identity<typeof DishwasherAlarmClientConstructor> {}
export const DishwasherAlarmClient: DishwasherAlarmClientConstructor = DishwasherAlarmClientConstructor;
