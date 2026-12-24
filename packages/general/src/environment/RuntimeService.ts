/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { DiagnosticPresentation } from "#log/DiagnosticPresentation.js";
import { asError } from "#util/Error.js";
import type { Lifetime } from "#util/Lifetime.js";
import { Diagnostic } from "../log/Diagnostic.js";
import { DiagnosticSource } from "../log/DiagnosticSource.js";
import { Logger } from "../log/Logger.js";
import type { Constructable } from "../util/Construction.js";
import { type Destructable, Lifecycle } from "../util/Lifecycle.js";
import { Observable } from "../util/Observable.js";
import type { Environment } from "./Environment.js";
import { Environmental } from "./Environmental.js";
import type { Worker } from "./Worker.js";

const logger = Logger.get("Runtime");

/**
 * Handles lifecycle management of other components.
 */
export class RuntimeService {
    #env: Environment;
    #lifetime: Lifetime;
    #workers = new Set<Worker>();

    /**
     * Workers whose closure has begun. A close may settle long after it starts, and the worker stays
     * installed until it does, so this is what keeps a second cancellation from closing it again.
     * Taking on work does not clear it: a worker that is closing is not one waiting to be closed.
     */
    #closing = new Set<Worker>();
    #workerDeleted = Observable<[]>();
    #canceled = false;

    /** Set while {@link cancel} closes workers, so the disposals it adds do not read as new work. */
    #cancelling = false;

    /**
     * Identifies the current run of cancellations. A closure scheduled for the moment construction
     * succeeds cannot be withdrawn, so it carries the generation it was scheduled in and acts only
     * while that is still current — one closure per worker however often the runtime cancels.
     */
    #cancelGeneration = 0;
    #started = Observable<[]>();
    #stopped = Observable<[]>();
    #crashed = Observable<[cause: any]>();

    constructor(environment: Environment) {
        this.#env = environment;
        this.#lifetime = this.#env.join("runtime");
        environment.set(RuntimeService, this);
        DiagnosticSource.add(this);
    }

    /**
     * Add a {@link Worker}, either directly or by invoking an {@link Initiator}.
     *
     * The runtime considers itself "active" if there are one or more workers installed.
     *
     * A worker must either be {@link PromiseLike} or {@link Constructable} for the runtime to detect completion. On
     * completion the worker is removed and destroyed if the worker is {@link Destructable}.
     *
     * Once added, the {@link worker} is owned by the RuntimeService until closed, resolved or removed via
     * {@link delete}.
     */
    add(worker: RuntimeService.NewWorker) {
        if (!worker) {
            return;
        }

        if (typeof worker === "function") {
            try {
                this.add(worker(this.#env));
            } catch (e) {
                this.#crash(asError(e));
            }
            return;
        }

        if (this.#workers.has(worker)) {
            return;
        }

        // Work arriving means the runtime is no longer shutting down, so a cancellation waiting on a
        // worker that had not finished starting must not still close it. Nothing disarms an
        // already-scheduled onSuccess, so the schedule reads the generation when it fires. A worker
        // whose closure is already under way is not disarmed by this: it is closing, not waiting.
        if (this.#canceled && !this.#cancelling) {
            this.#canceled = false;
            this.#cancelGeneration++;
        }

        this.#workers.add(worker);
        if (this.#workers.size === 1) {
            this.#started.emit();
        }

        // For PromiseLike just track until resolution
        if (worker.then) {
            Promise.resolve(worker)
                .catch(error => this.#crash(error))
                .finally(() => {
                    this.delete(worker);
                });
            return;
        }

        if (worker.construction?.change) {
            // Constructable
            worker.construction.change.on(status => {
                switch (status) {
                    case Lifecycle.Status.Crashed:
                        this.#crash();
                        break;

                    case Lifecycle.Status.Destroyed:
                        this.delete(worker);
                        break;
                }
            });
        }
    }

    /**
     * Remove a worker.
     */
    delete(worker: Worker) {
        if (!this.#workers.has(worker)) {
            return;
        }

        // Remove the worker
        this.#workers.delete(worker);
        this.#closing.delete(worker);
        this.#workerDeleted.emit();

        // If there are still non-helper workers, remain in active state
        if (this.#workers.size) {
            return;
        }

        // No workers except helpers; cancel helpers and exit
        this.cancel();

        // Emit stopped event when all activity stops.  Safe to ignore rejection because this promise can't reject
        void this.inactive.finally(() => this.#stopped.emit());
    }

    /**
     * Emits when a worker is added when previously there were none.
     */
    get started() {
        return this.#started;
    }

    /**
     * Emits when the last worker departs.
     */
    get stopped() {
        return this.#stopped;
    }

    /**
     * Emits when a worker experiences an unhandled error.
     */
    get crashed() {
        return this.#crashed;
    }

    static [Environmental.create](environment: Environment) {
        return new this(environment);
    }

    /**
     * Cancel execution.
     *
     * On cancel the runtime destroys all workers.
     */
    cancel() {
        if (this.#canceled) {
            return;
        }
        this.#canceled = true;
        logger.notice("Shutting down");

        this.#cancelling = true;
        try {
            for (const worker of this.#workers) {
                const disposal = this.#cancelWorker(worker);
                if (disposal) {
                    this.add(disposal);
                }
            }
        } finally {
            this.#cancelling = false;
        }
    }

    /**
     * Interrupt handler.  Triggered by e.g. SIGINT on unixish systems.
     *
     * The default implementation cancels the runtime.
     */
    interrupt() {
        this.cancel();

        if (typeof MatterHooks !== "undefined") {
            MatterHooks.interrupt();
        }
    }

    /**
     * Resolves when no workers are active.
     */
    get inactive() {
        if (!this.#workers.size) {
            return Promise.resolve();
        }

        return new Promise<void>(resolve => {
            const listener = () => {
                if (!this.#workers.size) {
                    this.#workerDeleted.off(listener);
                    resolve();
                }
            };
            this.#workerDeleted.on(listener);
        });
    }

    async close() {
        using _closing = this.#lifetime.closing();

        this.cancel();
        await this.inactive;
        this.#env.delete(RuntimeService, this);
        DiagnosticSource.delete(this);
    }

    [Symbol.asyncDispose]() {
        return this.close();
    }

    get [Diagnostic.value]() {
        return Diagnostic.node("🛠", `workers for ${this.#env.name}`, {
            children: [...this.#workers].map(worker => {
                let diagnostic: unknown = worker[DiagnosticPresentation.name];

                if (diagnostic === undefined) {
                    diagnostic = Diagnostic.valueOf(worker);

                    if (diagnostic === undefined) {
                        diagnostic = worker.toString();
                    }
                }

                return diagnostic;
            }),
        });
    }

    #cancelWorker(worker: Worker) {
        if (this.#closing.has(worker)) {
            return;
        }

        const cancel = () => {
            this.#closing.add(worker);

            try {
                if (worker.close) {
                    return Promise.resolve(worker.close())
                        .catch(unhandled)
                        .finally(() => this.delete(worker));
                }

                if (worker[Symbol.asyncDispose]) {
                    return Promise.resolve(worker[Symbol.asyncDispose]?.())
                        .catch(unhandled)
                        .finally(() => this.delete(worker));
                }

                if (worker[Symbol.dispose]) {
                    worker[Symbol.dispose]?.();
                    this.delete(worker);
                    return;
                }
            } catch (e) {
                unhandled(e);
                this.delete(worker);
            }

            // No means of cancellation so we just need to wait for the worker to exit
        };

        if (worker.construction) {
            const generation = this.#cancelGeneration;

            worker.construction.onSuccess(() => {
                // Only still wanted if the runtime has not taken on work since, and only for a worker
                // the runtime still owns — delete() drops it from #workers
                if (generation === this.#cancelGeneration && this.#workers.has(worker)) {
                    return cancel();
                }
            });
            return;
        }

        return cancel();

        function unhandled(e: unknown) {
            logger.error(`Unhandled error closing worker:`, e);
        }
    }

    #crash(cause?: Error) {
        if (cause) {
            logger.fatal(cause);
        }
        this.crashed.emit(cause);
        this.cancel();
    }
}

export namespace RuntimeService {
    /**
     * A function that initiates work.
     */
    export interface Initiator {
        (env: Environment): NewWorker;
    }

    export type NewWorker = Worker | Initiator | void;
}
