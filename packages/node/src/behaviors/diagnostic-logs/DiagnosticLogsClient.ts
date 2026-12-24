/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/*** THIS FILE IS GENERATED, DO NOT EDIT ***/

import { DiagnosticLogs } from "@matter/types/clusters/diagnostic-logs";
import { ClientBehavior } from "../../behavior/cluster/ClientBehavior.js";
import type { Identity } from "@matter/general";

export const DiagnosticLogsClientConstructor = ClientBehavior(DiagnosticLogs);
export interface DiagnosticLogsClient extends InstanceType<typeof DiagnosticLogsClientConstructor> {}
export interface DiagnosticLogsClientConstructor extends Identity<typeof DiagnosticLogsClientConstructor> {}
export const DiagnosticLogsClient: DiagnosticLogsClientConstructor = DiagnosticLogsClientConstructor;
