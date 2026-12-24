/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Datasource } from "#behavior/state/managed/Datasource.js";
import type { ClientCacheBuffer } from "#storage/client/ClientCacheBuffer.js";
import { DatasourceCache } from "#storage/client/DatasourceCache.js";
import type { RemoteWriter } from "#storage/client/RemoteWriter.js";
import { createPromise } from "@matter/general";
import type { Val, WriteResult } from "@matter/protocol";
import { EndpointNumber } from "@matter/types";

export function createCache(options?: {
    buffer?: ClientCacheBuffer;
    localWriter?: {
        persistInTransaction: (...args: any[]) => Promise<void>;
        persist: (...args: any[]) => Promise<void>;
    };
}) {
    return new DatasourceCache({
        writer: sendingWriter([]),
        nodeId: "test-peer",
        endpointNumber: EndpointNumber(1),
        behaviorId: "test",
        localWriter: options?.localWriter as any,
        buffer: options?.buffer,
    });
}

/**
 * A remote writer that prepares every proposal as it is and answers every write with {@link statuses}.
 */
export function sendingWriter(statuses: WriteResult.AttributeStatus[]): RemoteWriter {
    return {
        assertWritable: () => {},
        prepare: ({ number, behaviorId, values }) => preparedWrite(number, behaviorId, values),
        send: async () => statuses,
    };
}

export function preparedWrite(
    number: EndpointNumber,
    behaviorId: string,
    values: Val.Struct,
): RemoteWriter.PreparedWrite {
    return { number, behaviorId, values, attributes: [], declined: [] };
}

export function attrs(entries: Record<string, unknown>): Val.StructMap {
    return new Map(Object.entries(entries));
}

/** A localWriter that records persist calls without touching the transaction's type-safe set() */
export function trackingWriter() {
    const persisted: Val.Struct[] = [];
    return {
        persisted,
        persistInTransaction: async (_tx: any, _ep: any, _bid: any, vals: Val.Struct) => {
            persisted.push(vals);
        },
        persist: async (_ep: any, _bid: any, vals: Val.Struct) => {
            persisted.push(vals);
        },
        erase: async () => {},
    };
}

/** A consumer that applies values to {@link values} and records each announcement when it runs. */
export function recordingConsumer() {
    const values: Val.Struct = {};
    const integrated = new Array<Val.Struct>();
    const announced = new Array<Val.Struct>();
    const consumer = {
        readValues: (keys: Set<string>) => {
            const read: Val.Struct = {};
            for (const key of keys) {
                if (key in values) {
                    read[key] = values[key];
                }
            }
            return read;
        },
        snapshot: () => ({ ...values }),
        releaseValues: () => ({ ...values }),
        integrate: (changes: Val.StructMap) => {
            const change = Object.fromEntries(changes);
            Object.assign(values, change);
            integrated.push(change);
            return async () => {
                announced.push(change);
            };
        },
    } satisfies Datasource.ExternallyMutableStore.Consumer;
    return { values, integrated, announced, consumer };
}

/**
 * A local writer whose every persist waits until the test lets it finish, then patches {@link stored} like
 * storage does, or fail.
 */
export function gatedWriter() {
    const stored: Val.Struct = {};
    const pending = new Array<{ values: Val.Struct; finish: () => void; fail: (error: Error) => void }>();
    return {
        stored,
        pending,
        persistInTransaction: async () => {},
        persist: async (_ep: unknown, _bid: unknown, values: Val.Struct) => {
            const { promise, resolver, rejecter } = createPromise<void>();
            pending.push({ values, finish: resolver, fail: rejecter });
            await promise;
            Object.assign(stored, values);
        },

        /**
         * Finish {@link count} persists.  Each round waits for the next persist to start, then finishes the newest
         * unfinished one, so an older persist finishes after a newer one whenever the cache lets both run at once.
         */
        async finishNewestFirst(count: number) {
            const finished = new Set<number>();
            while (finished.size < count) {
                for (let i = 0; i < 10 && pending.length === finished.size; i++) {
                    await MockTime.yield();
                }
                const newest = pending.length - 1;
                const index = finished.has(newest) ? pending.findIndex((_, i) => !finished.has(i)) : newest;
                pending[index].finish();
                finished.add(index);
            }
        },
    };
}
