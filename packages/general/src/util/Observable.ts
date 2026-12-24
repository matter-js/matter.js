/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Diagnostic } from "#log/Diagnostic.js";
import type { Duration } from "#time/Duration.js";
import { Time, type Timer } from "#time/Time.js";
import { Instant, Millis, Seconds } from "#time/TimeUnit.js";
import { Logger } from "../log/Logger.js";
import { AbortedError, ImplementationError } from "../MatterError.js";
import "../polyfills/disposable.js";
import { asError } from "./Error.js";
import { MaybePromise } from "./Promises.js";

const logger = Logger.get("Observable");

/**
 * A callback function for observables.
 *
 * The observer return value effects how an {@link Observable} emits:
 *
 *   - If an observer returns undefined the {@link Observable} invokes the next observer immediately.
 *
 *   - If an observer returns a {@link Promise}, the {@link Observable} awaits the return value then continues as
 *     described here.  The emitter must then await the {@link Promise} returned by {@link Observable.emit}.
 *
 *   - Any other return value is returned by {@link Observable.emit} and subsequent observers do not see emission.
 *
 * @param payload a list of arguments to be emitted
 */
export interface Observer<T extends any[] = any[], R = void> {
    (...payload: T): R | undefined;
    [observant]?: boolean;
}

export interface AsyncObserver<T extends any[] = any[], R = void> extends Observer<T, MaybePromise<R>> {}

/**
 * A discrete event that may be monitored via callback.  Could call it "event" but that could be confused with Matter
 * cluster events and/or DOM events.
 *
 * @param T arguments, should be a named tuple
 */
export interface Observable<T extends any[] = any[], R = void> extends AsyncIterable<T>, PromiseLike<T> {
    /**
     * Notify observers.
     */
    emit(...args: T): R | undefined;

    /**
     * Add an observer.
     */
    on(observer: Observer<T, R>): void;

    /**
     * Add an observer that may be released via disposal.
     */
    use(observer: Observer<T, R>): Disposable;

    /**
     * Add a "once" observer that may be released via disposal.
     */
    useOnce(observer: Observer<T, R>): Disposable;

    /**
     * Remove an observer.
     */
    off(observer: Observer<T, R>): void;

    /**
     * Add an observer that emits once then is unregistered.
     */
    once(observer: Observer<T, R>): void;

    /**
     * True if at least one observer counts as observant; see {@link observant}.
     */
    isObserved: boolean;

    /**
     * The value of {@link isObserved}, which emits when it changes.
     *
     * Created on first access and brought up to date on each access.  An observable whose `observed` nobody accessed
     * does not track it.
     */
    readonly observed: ObservableValue<[boolean]>;

    /**
     * Determine whether an observer is registered.
     */
    isObservedBy(observer: Observer<T, R>): boolean;

    /**
     * Whether this observable supports async observers.
     */
    isAsync: boolean;

    /**
     * Creates a promise that resolves when next emitted.
     */
    then<TResult1 = T, TResult2 = never>(
        onfulfilled?: ((value: T[0]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2>;

    /**
     * A diagnostic aid; set this to produce detailed logs of emission.
     */
    traceAs: string | undefined;

    /**
     * Observable supports standard "for await (const value of observable").
     *
     * Using an observer in this manner limits your listener to the first parameter normally emitted and your observer
     * cannot return a value.
     */
    [Symbol.asyncIterator](): AsyncIterator<T[0]>;

    /**
     * Release resources associated with the observable.
     */
    [Symbol.dispose](): void;
}

/**
 * An observable value.
 *
 * This is a stateful observable that remembers its last emitted value and maps to standard Promise semantics.
 *
 * Unlike a normal {@link Observable}, awaiting an {@link ObservableValue} will result in immediate resolution if the
 * value is truthy, and immediately upon updating to a truthy value otherwise.
 *
 * Emitting values uses normal {@link Observable} semantics: all values (including falsy values) are emitted to
 * observers and stored as the current {@link ObservableValue.value}.  However, the promise interface still resolves
 * only when the current value is truthy.
 *
 * Also unlike a normal {@link Observable}, an {@link ObservableValue} may be placed into an error state which will
 * result in rejection if awaited.
 */
export interface ObservableValue<T extends [any, ...any[]] = [boolean], R extends MaybePromise<void> = void>
    extends Observable<T, R>, Promise<T[0]> {
    /**
     * The current value.
     *
     * Setting the value updates state and may resolve the promise interface when the value is truthy, but does not
     * emit an event.  Use {@link emit} to notify observers.
     */
    value: T[0] | undefined;

    error?: Error;

    /**
     * Place the observable into an error state.
     *
     * The error is cleared on next emit.
     */
    reject(cause: unknown): void;

    then<TResult1 = T, TResult2 = never>(
        onfulfilled?: ((value: T[0]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2>;

    catch<TResult = never>(
        onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null,
    ): Promise<T[0] | TResult>;

    onError(handler: (cause: Error) => void): void;

    offError(handler: (cause: Error) => void): void;

    useError(handler: (cause: Error) => void): Disposable;
}

/**
 * An observer may designate itself as "not observant" for the purposes of {@link Observable.isObserved} by returning
 * false from this field.
 */
export const observant = Symbol("consider-observed");

/**
 * An {@link Observable} that explicitly supports asynchronous observers.
 */
export interface AsyncObservable<T extends any[] = any[], R = void> extends Observable<T, MaybePromise<R>> {}

/**
 * An {@link ObservableValue} that explicitly supports asynchronous observers.
 */
export interface AsyncObservableValue<T extends [any, ...any[]] = [boolean]> extends ObservableValue<T, MaybePromise> {}

export type ObserverErrorHandler = (error: Error, observer: Observer<any[], any>) => void;

/**
 * A concrete {@link Observable} implementation.
 */
export class BasicObservable<T extends any[] = any[], R = void> implements Observable<T, R> {
    #isAsync = false;
    #observers?: Set<Observer<T, R>>;
    #once?: Set<Observer<T, R>>;
    #observed?: ObservableValue<[boolean]>;
    #instrumentAs?: string;

    #joinIteration?: () => Promise<Next<T>>;
    #removeIterator?: () => void;
    #stopIteration?: () => void;

    constructor(handleError?: ObserverErrorHandler, isAsync?: boolean) {
        if (handleError) {
            this.handleError = handleError;
        }
        if (isAsync) {
            this.#isAsync = true;
        }
    }

    set traceAs(name: string | undefined) {
        this.#instrumentAs = name;
    }

    [Symbol.dispose]() {
        this.#observers = this.#once = undefined;

        this.#stopIteration?.();
        this.observersChanged();
    }

    protected handleError(error: Error, _observer: Observer<any[], any>) {
        throw error;
    }

    set isAsync(isAsync: boolean) {
        this.#isAsync = isAsync;
    }

    get isAsync() {
        return this.#isAsync;
    }

    get isObserved() {
        return this.computeIsObserved();
    }

    get observed(): ObservableValue<[boolean]> {
        if (this.#observed === undefined) {
            this.#observed = ObservableValue<[boolean]>(this.computeIsObserved());
        } else {
            // An observer's observant state may change where no mutation here sees it
            this.observersChanged();
        }
        return this.#observed;
    }

    /**
     * Determines {@link isObserved} from the current observers.  A subclass whose observed state has another input
     * extends this and calls {@link observersChanged} when that input changes.
     */
    protected computeIsObserved() {
        if (this.#observers) {
            for (const observer of this.#observers) {
                if (observer[observant] !== false) {
                    return true;
                }
            }
        }

        if (this.#once) {
            for (const observer of this.#once) {
                if (observer[observant] !== false) {
                    return true;
                }
            }
        }

        return false;
    }

    /**
     * Whether any observer is registered, observant or not.
     */
    protected get hasObservers() {
        return !!this.#observers?.size;
    }

    /**
     * Brings {@link observed} up to date after an input of {@link computeIsObserved} changed.
     */
    protected observersChanged() {
        const observed = this.#observed;
        if (observed === undefined) {
            return;
        }
        const isObserved = this.computeIsObserved();
        if (observed.value !== isObserved) {
            observed.emit(isObserved);
        }
    }

    isObservedBy(observer: Observer<T, R>) {
        return !!this.#observers?.has(observer);
    }

    emit(...payload: T): R | undefined {
        if (!this.#observers) {
            return;
        }

        // Iterate over a clone of observers so we do not trigger new observers added during observation
        const observers = [...this.#observers];

        let nextObserver = 0;

        const next = () => {
            const observer = observers[nextObserver];

            if (this.#once?.has(observer)) {
                this.#once.delete(observer);
                this.#observers?.delete(observer);
                this.observersChanged();
            }

            if (this.#instrumentAs) {
                logger.debug(
                    Diagnostic.strong(this.#instrumentAs),
                    `invoking #${nextObserver++}`,
                    Diagnostic.strong(observer.name || "(anon)"),
                );
            }

            return observer;
        };

        let log: undefined | ((observer: Observer<any, any>) => void), done: undefined | (() => void);
        if (this.#instrumentAs) {
            logger.debug(Diagnostic.strong(this.#instrumentAs), "emitting");

            log = (observer: Observer<any, any>) => {
                logger.debug(
                    Diagnostic.strong(this.#instrumentAs),
                    `invoking #${nextObserver++}`,
                    Diagnostic.strong(observer.name || "(anon)"),
                );
            };

            done = () => {
                logger.debug(Diagnostic.strong(this.#instrumentAs), "emission complete");
            };
        }

        // Initially emit using a synchronous loop.  When we hit the first promise we convert to an async function
        for (; nextObserver < observers.length; nextObserver++) {
            let result: ReturnType<Observer<T, R>>;

            let observer = next();

            try {
                log?.(observer);
                result = observer(...payload);
            } catch (e) {
                this.handleError(asError(e), observer);
            }

            if (result === undefined) {
                continue;
            }

            // If observer was async (which we can only conclude after invocation), switch to async emission
            if (MaybePromise.is(result)) {
                const emitAsync = async () => {
                    while (true) {
                        if (MaybePromise.is(result)) {
                            try {
                                result = await result;
                            } catch (e) {
                                result = undefined;
                                this.handleError(asError(e), observer);
                            }
                        }

                        if (result !== undefined) {
                            return result;
                        }

                        nextObserver++;
                        if (nextObserver >= observers.length) {
                            break;
                        }

                        observer = next();

                        try {
                            result = observer(...payload);
                        } catch (e) {
                            this.handleError(asError(e), observer);
                        }
                    }

                    done?.();
                };

                return emitAsync() as R | undefined;
            }

            done?.();

            return result;
        }
    }

    on(observer: Observer<T, R>) {
        if (!this.#observers) {
            this.#observers = new Set();
        }
        this.#observers.add(observer);
        this.observersChanged();
    }

    use(observer: Observer<T, R>) {
        this.on(observer);
        return {
            [Symbol.dispose]: () => {
                this.off(observer);
            },
        };
    }

    useOnce(observer: Observer<T, R>) {
        this.once(observer);
        return {
            [Symbol.dispose]: () => {
                this.off(observer);
            },
        };
    }

    off(observer: Observer<T, R>) {
        this.#observers?.delete(observer);
        this.#once?.delete(observer);
        this.observersChanged();
    }

    once(observer: Observer<T, R>) {
        if (!this.#once) {
            this.#once = new Set();
        }
        this.#once.add(observer);
        this.on(observer);
    }

    then<TResult1 = T, TResult2 = never>(
        onfulfilled?: ((value: T[0]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return nextEmitOf(this).then(onfulfilled, onrejected);
    }

    async *[Symbol.asyncIterator](): AsyncIterator<T[0]> {
        let promise = this.#addIterator();

        try {
            while (promise) {
                const next = await promise;
                if (!next) {
                    break;
                }
                promise = next.promise;
                yield next.value[0];
            }
        } finally {
            this.#removeIterator?.();
        }
    }

    detachObservers(): DetachedObservers<T, R> | undefined {
        this.#stopIteration?.();

        if (!this.#observers?.size) {
            return;
        }

        const detached = {
            observers: this.#observers,
            once: this.#once,
        };

        this.#observers = this.#once = undefined;
        this.observersChanged();

        return detached;
    }

    attachObservers(detached: DetachedObservers<T, R>) {
        if (!detached.observers) {
            return;
        }
        for (const observer of detached.observers) {
            if (detached.once?.has(observer)) {
                this.once(observer);
            } else {
                this.on(observer);
            }
        }
    }

    #addIterator() {
        if (this.#joinIteration) {
            return this.#joinIteration();
        }

        let resolve: (next: Next<T>) => void;
        let iteratorCount = 1;

        function newPromise() {
            return new Promise<Next<T>>(r => (resolve = r));
        }

        let promise = newPromise();

        function observer(...args: T): undefined {
            const oldResolve = resolve;
            promise = newPromise();
            oldResolve({ value: args, promise });
        }

        this.on(observer);

        this.#joinIteration = () => {
            iteratorCount++;
            return promise;
        };

        this.#removeIterator = () => {
            if (!--iteratorCount) {
                this.#stopIteration?.();
            }
        };

        this.#stopIteration = () => {
            this.off(observer);
            resolve(undefined);
            this.#joinIteration = undefined;
            this.#stopIteration = undefined;
            this.#removeIterator = undefined;
        };

        return promise;
    }
}

type Next<T> = undefined | { value: T; promise: Promise<Next<T>> };

/**
 * The first payload value of the next emit of `observable`.
 *
 * Awaiting an {@link Observable} subscribes only when the await calls `then()`, one microtask later, so an emit right
 * after a state check or an action is missed.  This subscribes at once.
 *
 * Rejects with {@link AbortedError} and unsubscribes when `abort` fires first.
 */
export function nextEmitOf<T extends any[], R>(observable: Observable<T, R>, abort?: AbortSignal): Promise<T[0]> {
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            observable.off(observer);
            reject(new AbortedError(undefined, { cause: abort?.reason }));
        };
        const observer = (...payload: T): undefined => {
            abort?.removeEventListener("abort", onAbort);
            resolve(payload[0]);
        };
        if (abort?.aborted) {
            onAbort();
            return;
        }
        abort?.addEventListener("abort", onAbort, { once: true });
        observable.once(observer);
    });
}

/**
 * Create an {@link Observable}.
 */
export const Observable = constructObservable as unknown as {
    new <T extends any[], R = void>(errorHandler?: ObserverErrorHandler): Observable<T, R>;
    <T extends any[], R = void>(errorHandler?: ObserverErrorHandler): Observable<T, R>;
};

function constructObservable(handleError?: ObserverErrorHandler) {
    return new BasicObservable(handleError);
}

/**
 * Create an {@link AsyncObservable} that explicitly supports asynchronous results
 */
export const AsyncObservable = constructAsyncObservable as unknown as {
    new <T extends any[], R = void>(handleError?: ObserverErrorHandler): AsyncObservable<T, R>;
    <T extends any[], R = void>(handleError?: ObserverErrorHandler): AsyncObservable<T, R>;
};

function constructAsyncObservable(handleError?: ObserverErrorHandler) {
    return new BasicObservable(handleError, true);
}

function event<E, N extends string>(emitter: E, name: N) {
    const observer = (emitter as any)[name];
    if (typeof !observer?.on !== "function") {
        throw new ImplementationError(`Invalid event name ${name}`);
    }
    return observer as Observable;
}

/**
 * A concrete {@link ObservableValue} implementation.
 */
export class BasicObservableValue<T extends [any, ...any[]] = [boolean], R extends MaybePromise<void> = void>
    extends BasicObservable<T, R>
    implements ObservableValue<T, R>
{
    #value: T | undefined;
    #error?: Error;
    #awaiters?: {
        resolve?: ((value: T[0]) => void) | null;
        reject?: ((reason: any) => void) | null;
    }[];

    constructor(value?: T[0], handleError?: ObserverErrorHandler, isAsync?: boolean) {
        super(handleError, isAsync);
        this.#value = value;

        const maybeResolve = this.#maybeResolve.bind(this) as unknown as Observer<T, R>;
        Object.defineProperty(maybeResolve, observant, { value: false });
        this.on(maybeResolve);
    }

    get value(): T[0] | undefined {
        return this.#value;
    }

    set value(value: T[0] | undefined) {
        this.#maybeResolve(value);
    }

    get error() {
        return this.#error;
    }

    reject(cause: unknown) {
        cause = asError(cause);
        this.#value = undefined;
        this.#error = cause as Error;
        const awaiters = this.#awaiters;
        if (awaiters) {
            this.#awaiters = undefined;
            for (const awaiter of awaiters) {
                awaiter.reject?.(cause as Error);
            }
        }
    }

    #maybeResolve(value: T[0] | undefined) {
        this.#value = value;
        if (!this.#value) {
            return;
        }

        const awaiters = this.#awaiters;
        if (awaiters) {
            this.#awaiters = undefined;
            for (const awaiter of awaiters) {
                awaiter.resolve?.(this.#value);
            }
        }
    }

    override then<TResult1 = T, TResult2 = never>(
        onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        if (this.#error) {
            return Promise.reject(this.#error).then(onfulfilled, onrejected);
        }
        if (this.#value) {
            return Promise.resolve(this.#value).then(onfulfilled, onrejected);
        }

        return new Promise<T>((resolve, reject) => {
            if (!this.#awaiters) {
                this.#awaiters = [];
            }
            this.#awaiters.push({ resolve, reject });
        }).then(onfulfilled, onrejected);
    }

    catch<TResult = never>(
        onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null,
    ): Promise<T | TResult> {
        return this.then(undefined, onrejected);
    }

    onError(handler: (cause: Error) => void) {
        if (!this.#awaiters) {
            this.#awaiters = [];
        }
        this.#awaiters?.push({ resolve: undefined, reject: handler });
    }

    offError(handler: (cause: Error) => void) {
        this.#awaiters = this.#awaiters?.filter(awaiter => awaiter.resolve !== undefined || awaiter.reject !== handler);
    }

    useError(handler: (cause: Error) => void) {
        this.onError(handler);

        return {
            [Symbol.dispose]: () => {
                this.offError(handler);
            },
        };
    }

    finally(onfinally?: (() => void) | null): Promise<T> {
        return Promise.resolve(this).finally(onfinally);
    }

    [Symbol.toStringTag] = "Promise";
}

/**
 * Create an {@link ObservableValue}.
 */
export const ObservableValue = constructObservableValue as unknown as {
    new <T extends [any, ...any[]]>(value?: T[0], errorHandler?: ObserverErrorHandler): ObservableValue<T>;
    <T extends [any, ...any[]]>(value?: T[0], errorHandler?: ObserverErrorHandler): ObservableValue<T>;
};

function constructObservableValue(value?: unknown, handleError?: ObserverErrorHandler) {
    return new BasicObservableValue<any>(value, handleError);
}

/**
 * Create an {@link AsyncObservableValue}.
 */
export const AsyncObservableValue = constructAsyncObservableValue as unknown as {
    new <T extends [any, ...any[]]>(value?: T[0], errorHandler?: ObserverErrorHandler): AsyncObservableValue<T>;
    <T extends [any, ...any[]]>(value?: T[0], errorHandler?: ObserverErrorHandler): AsyncObservableValue<T>;
};

function constructAsyncObservableValue(value?: unknown, handleError?: ObserverErrorHandler) {
    return new BasicObservableValue<any>(value, handleError, true);
}

/**
 * A set of observables.  You can bind events using individual observables or the methods emulating a subset Node's
 * EventEmitter.
 *
 * To maintain type safety, implementers define events as observable child properties.
 */
export class EventEmitter {
    // True private screws up TS types
    private events?: Record<string, AsyncObservable | undefined>;

    emit<This, N extends EventEmitter.NamesOf<This>>(this: This, name: N, ...payload: EventEmitter.PayloadOf<This, N>) {
        event(this, name).emit(...payload);
    }

    addListener<This, N extends EventEmitter.NamesOf<This>>(
        this: This,
        name: N,
        handler: EventEmitter.ObserverOf<This, N>,
    ) {
        event(this, name).on(handler as any);
    }

    removeListener<This, N extends EventEmitter.NamesOf<This>>(
        this: This,
        name: N,
        handler: EventEmitter.ObserverOf<This, N>,
    ) {
        event(this, name).off(handler as any);
    }

    addEvent(name: string, event?: AsyncObservable) {
        if (!this.events) {
            this.events = {};
        }

        this.events[name] = event;
    }

    getEvent(name: string) {
        if (!this.events || !(name in this.events)) {
            throw new ImplementationError(`No such event ${name}`);
        }

        return this.events[name] ?? (this.events[name] = Observable());
    }

    hasEvent(name: string, onlyIfInitialized = false) {
        return this.events && (onlyIfInitialized ? this.events[name] : name in this.events);
    }

    get eventNames() {
        return this.events ? Object.keys(this.events) : [];
    }

    [Symbol.dispose]() {
        if (!this.events) {
            return;
        }

        for (const event of Object.values(this.events)) {
            event?.[Symbol.dispose]?.();
        }

        this.events = undefined;
    }
}

export namespace EventEmitter {
    /**
     * Legal event names.  If there are no events defined, assume this is an
     * untyped instance and allow any argument.
     */
    export type NamesOf<This> = [EventNames<This>] extends [never] ? string : EventNames<This>;

    export type EventNames<This> = string &
        keyof {
            [K in keyof This as This[K] extends Observable ? K : never]: true;
        };

    /**
     * Arguments for an event.  If there are no events defined, assume this is
     * an untyped emitter and allow any argument.
     */
    export type PayloadOf<This, E extends string> = [EventPayload<This, E>] extends [never]
        ? any[]
        : EventPayload<This, E>;

    export type EventPayload<This, E extends string> = This extends { [K in E]: Observable<infer T extends any[]> }
        ? T
        : never;

    export type ObserverOf<This, E extends string> = Observable<PayloadOf<This, E>>;
}

/**
 * An {@link Observable} that proxies to another {@link Observable}.
 *
 * Events emitted here instead emit on the target {@link Observable}.  Events emitted on the target emit locally via
 * a listener the proxy installs on the target while it has observers.  That listener is observant while the proxy has
 * an observant observer, so the target's {@link Observable.isObserved} counts the proxy's observers.  The proxy reads
 * the {@link observant} state of its observers when they are added or removed, so it must not change in between.
 *
 * This is useful for managing a subset of {@link Observer}s for an {@link Observable}.
 *
 * Note that this "proxy" acts as a proxy but is not a JS {@link Proxy}.
 */
export class ObservableProxy extends BasicObservable {
    #target: Observable;
    #emitter = super.emit.bind(this);

    /**
     * Whether the emitter is registered on the target, and if so, whether it is observant.  The target only sees a
     * change of the emitter through `on` and `off`, so the emitter is registered again whenever its observant state
     * changes.
     */
    #registeredAs?: boolean;

    constructor(target: Observable) {
        super();

        Object.defineProperty(this.#emitter, observant, {
            get: () => this.#registeredAs === true,
        });

        this.#target = target;
        this.emit = this.#target.emit.bind(this.#target);
    }

    override get isObserved(): boolean {
        return this.#target.isObserved;
    }

    override get observed() {
        return this.#target.observed;
    }

    protected override observersChanged() {
        const registeredAs = this.#registeredAs;
        const registerAs = this.hasObservers ? this.computeIsObserved() : undefined;
        if (registerAs === registeredAs) {
            return;
        }
        // Set first: the target's `off` may emit `observed` to a listener that changes the proxy's observers again
        this.#registeredAs = registerAs;
        if (registeredAs !== undefined) {
            this.#target.off(this.#emitter);
        }
        if (registerAs !== undefined) {
            this.#target.on(this.#emitter);
        }
    }

    override emit: (...payload: any) => any | undefined;

    protected get target() {
        return this.#target;
    }
}

interface ObserverRegistration {
    observer: Observer<any[], any>;
    target?: {};
    bound: Observer<any[], any>;
}

/**
 * A collection of observers managed as a unit.  This makes it convenient to deregister multiple observers when an
 * object closes.
 */
export class ObserverGroup {
    #defaultTarget?: {};
    #observers = new Map<Observable<any[], any> | AsyncObservable<any>, ObserverRegistration[]>();

    constructor(target?: {}) {
        this.#defaultTarget = target;
    }

    on<T extends any[], R>(
        observable: Observable<T, R>,
        observer: Observer<ObserverGroup.VarArgs<NoInfer<T>>, NoInfer<R>>,
        target?: {},
    ): void;

    on<T extends any[], R>(
        observable: AsyncObservable<T, R>,
        observer: AsyncObserver<ObserverGroup.VarArgs<NoInfer<T>>, NoInfer<R>>,
        target?: {},
    ): void;

    /**
     * Add an observer.
     *
     * @param observable the observable to observe
     * @param observer the observer function
     * @param target optional "this" to bind the observer
     */
    on<T extends any[], R>(
        observable: Observable<T, R> | AsyncObservable<T, R>,
        observer: Observer<ObserverGroup.VarArgs<NoInfer<T>>, NoInfer<R>>,
        target = this.#defaultTarget,
    ) {
        const bound = target === undefined ? observer : observer.bind(target);
        observable.on(bound as Observer<T, R>);
        const registration = { observer, target, bound };
        const registrations = this.#observers.get(observable);
        if (registrations === undefined) {
            this.#observers.set(observable, [registration]);
        } else {
            registrations.push(registration);
        }
    }

    /**
     * Remove a single observer.
     *
     * @param observable the observable to observe
     * @param observer the observer function
     * @param target if the observer was bound in {@link on} this must match the bound target
     */
    off<T extends any[]>(
        observable: Observable<T> | AsyncObservable<T>,
        observer: Observer<NoInfer<T>>,
        target = this.#defaultTarget,
    ) {
        const registrations = this.#observers.get(observable);
        const index =
            registrations?.findIndex(
                registration => registration.observer === observer && registration.target === target,
            ) ?? -1;
        if (registrations === undefined || index === -1) {
            return;
        }

        const [{ bound }] = registrations.splice(index, 1);
        if (!registrations.length) {
            this.#observers.delete(observable);
        }
        observable.off(bound);
    }

    /**
     * Checks if there are any observers currently subscribed to the given observable.
     *
     * @param observable the observable to observe
     */
    observes(observable: Observable<any[], any> | AsyncObservable<any>) {
        return (this.#observers.get(observable)?.length ?? 0) > 0;
    }

    /**
     * Checks if the given observer is subscribed to the given observable.
     *
     * @param observable the observable to observe
     * @param observer the observer function
     */
    has(observable: Observable<any[], any> | AsyncObservable<any>, observer: Observer<any[], any>) {
        return this.#observers.get(observable)?.some(registration => registration.observer === observer) ?? false;
    }

    /**
     * Remove all observers. The instance can be reused afterward to add new observers.
     */
    close() {
        for (const [observable, registrations] of this.#observers.entries()) {
            for (const { bound } of registrations) {
                observable.off(bound);
            }
        }
        this.#observers.clear();
    }

    [Symbol.dispose]() {
        this.close();
    }
}

/**
 * {@link Observer}s detached from an {@link Observable}.
 */
export interface DetachedObservers<T extends any[] = any[], R = void> {
    observers?: Set<Observer<T, R>>;
    once?: Set<Observer<T, R>>;
}

export namespace ObserverGroup {
    /**
     * This is a workaround for a TS bug, without this the observer must provide a full argument set even if it does not
     * use all arguments.
     */
    export type VarArgs<T extends any[]> = T extends [...infer R, infer A] ? [...R, A] : T extends [infer A] ? A : [];
}

/**
 * An {@link Observable} that emits an algorithmically-reduced number of events.
 */
export class QuietObservable<T extends any[] = any[], R extends MaybePromise<void> = void>
    extends BasicObservable<T, R>
    implements QuietObservable.State<T, R>
{
    #emitAutomatically = QuietObservable.defaults.emitAutomatically;
    #suppressionEnabled = QuietObservable.defaults.suppressionEnabled;
    #minimumEmitInterval = QuietObservable.defaults.minimumEmitInterval;
    #shouldEmit?: QuietObservable.EmitPredicate<T>;
    #source?: Observable<T, R>;
    #sink?: Observable<T, R>;
    #sourceObserver?: Observer<T, R>;
    #sinkObserver?: Observer<T, R>;
    #watchesSink = false;
    #unwatchSink?: () => void;
    #deferredPayload?: T;
    #lastEmitAt?: number;
    #emitTimer?: Timer;

    constructor(config?: QuietObservable.Configuration<T, R>) {
        super();
        if (config) {
            this.config = config;
        }
    }

    get config() {
        return this;
    }

    set config(config: QuietObservable.Configuration<T, R>) {
        const { suppressionEnabled, minimumEmitInterval, emitAutomatically } = config;
        if (emitAutomatically !== undefined) {
            this.emitAutomatically = emitAutomatically;
        }
        if (suppressionEnabled !== undefined) {
            this.suppressionEnabled = suppressionEnabled;
        }
        if (minimumEmitInterval !== undefined) {
            this.minimumEmitInterval = minimumEmitInterval;
        }
        if ("shouldEmit" in config) {
            this.shouldEmit = config.shouldEmit;
        }
        if ("source" in config) {
            this.source = config.source;
        }
        if ("sink" in config) {
            this.sink = config.sink;
        }
        this.isAsync = config.isAsync ?? false;
    }

    get emitAutomatically() {
        return this.#emitAutomatically;
    }

    set emitAutomatically(value: boolean) {
        this.#emitAutomatically = value;
        if (value) {
            this.emitSoon();
        } else if (this.#emitTimer) {
            this.#stop();
        }
    }

    get suppressionEnabled() {
        return this.#suppressionEnabled;
    }

    set suppressionEnabled(value: boolean) {
        this.#suppressionEnabled = value;
    }

    get minimumEmitInterval() {
        return this.#minimumEmitInterval;
    }

    set minimumEmitInterval(value: Duration) {
        if (this.#minimumEmitInterval === value) {
            return;
        }
        const needStart = this.#emitTimer !== undefined;
        if (needStart) {
            this.#stop();
        }
        this.#minimumEmitInterval = value;
        if (needStart) {
            this.#start();
        }
    }

    get source() {
        return this.#source;
    }

    set source(source: Observable<T, R> | undefined) {
        if (this.#source === source) {
            return;
        }
        if (this.#source && this.#sourceObserver) {
            this.#source.off(this.#sourceObserver);
        } else if (this.#sourceObserver === undefined) {
            this.#sourceObserver = this.emit.bind(this);
        }
        this.#source = source;
        if (source) {
            source.on(this.#sourceObserver);
        }
    }

    get sink() {
        return this.#sink;
    }

    set sink(sink: Observable<T, R> | undefined) {
        if (this.#sink === sink) {
            return;
        }
        if (this.#sink && this.#sinkObserver) {
            this.off(this.#sinkObserver);
        }
        this.#unwatchSink?.();
        this.#sink = sink;
        if (sink) {
            this.#sinkObserver = (...payload) => sink.emit(...payload);
            this.#sinkObserver[observant] = false;
            this.on(this.#sinkObserver);
        }
        if (this.#watchesSink) {
            this.#watchSink();
        }
        this.observersChanged();
    }

    /**
     * Also follows the observers of {@link sink} from first access on.
     */
    override get observed() {
        const observed = super.observed;
        if (!this.#watchesSink) {
            this.#watchesSink = true;
            this.#watchSink();
        }
        return observed;
    }

    #watchSink() {
        const sink = this.#sink;
        if (sink === undefined) {
            return;
        }
        const refresh = () => this.observersChanged();
        sink.observed.on(refresh);
        this.#unwatchSink = () => {
            sink.observed.off(refresh);
            this.#unwatchSink = undefined;
        };
    }

    protected override computeIsObserved() {
        return super.computeIsObserved() || this.#sink?.isObserved === true;
    }

    get shouldEmit() {
        return this.#shouldEmit;
    }

    set shouldEmit(shouldEmit: QuietObservable.EmitPredicate<T> | undefined) {
        this.#shouldEmit = shouldEmit;
        if (this.#deferredPayload && shouldEmit?.(...this.#deferredPayload) === false) {
            this.#deferredPayload = undefined;
            this.#stop();
        }
    }

    override isObservedBy(observer: Observer<T, R>): boolean {
        return this.#sink?.isObservedBy(observer) || super.isObservedBy(observer);
    }

    override emit(...payload: T): R | undefined {
        const shouldEmit = this.#shouldEmit?.(...payload);
        if (shouldEmit === false) {
            return;
        }

        const immediate = shouldEmit === "now";
        if (!immediate && !this.#emitAutomatically) {
            this.#deferredPayload = payload;
            return;
        }

        const now = Time.nowMs;
        if (
            immediate ||
            !this.#suppressionEnabled ||
            this.#lastEmitAt === undefined ||
            this.#lastEmitAt + this.#minimumEmitInterval < now
        ) {
            return this.#emit(payload, now);
        }

        if (this.config.skipSuppressedEmits) {
            return;
        }

        this.#deferredPayload = payload;
        this.#start(now);
    }

    /**
     * Emit immediately, regardless of suppression configuration.
     */
    emitNow() {
        this.#stop();
        if (this.#deferredPayload) {
            this.#emit(this.#deferredPayload);
            this.#deferredPayload = undefined;
        }
    }

    /**
     * Emit as soon as allowed by suppression.
     */
    emitSoon() {
        if (this.#deferredPayload && this.#emitTimer === undefined) {
            this.#start();
        }
    }

    override [Symbol.dispose]() {
        this.#stop();
        this.#unwatchSink?.();
        this.#watchesSink = false;
    }

    #emit(payload: T, now?: number) {
        this.#deferredPayload = undefined;
        this.#lastEmitAt = now ?? Time.nowMs;
        this.#stop();
        return super.emit(...payload);
    }

    #start(now?: number) {
        if (this.#emitTimer || this.#deferredPayload === undefined) {
            return;
        }

        let timeout: Duration;
        if (this.#lastEmitAt === undefined) {
            timeout = Instant;
        } else {
            timeout = Millis(this.#minimumEmitInterval - ((now ?? Time.nowMs) - this.#lastEmitAt));
        }

        if (timeout <= 0) {
            this.emitNow();
        } else {
            this.#emitTimer = Time.getTimer("delayed emit", timeout, this.emitNow.bind(this));
            this.#emitTimer.start();
        }
    }

    #stop() {
        if (this.#emitTimer) {
            this.#emitTimer.stop();
            this.#emitTimer = undefined;
        }
    }
}

export namespace QuietObservable {
    export interface State<T extends any[] = any[], R extends MaybePromise<void> = void> {
        /**
         * If true this observable will emit within the suppression constraints.  If false it will only emit after calls
         * to {@link emitSoon} or {@link emitNow}.
         */
        emitAutomatically: boolean;

        /**
         * If true then emit rate is constrained.  If false emits will occur immediately.
         */
        suppressionEnabled: boolean;

        /**
         * The minimum time between emits in milliseconds.
         */
        minimumEmitInterval: Duration;

        /**
         * An input observable this observable will automatically observe to produce events.
         */
        source?: Observable<T, R>;

        /**
         * An output observable this observable will automatically emit to whenever it emits.
         */
        sink?: Observable<T, R>;

        /**
         * A predicate that determine whether a payload should emit.
         */
        shouldEmit?: EmitPredicate<T>;

        /**
         * Designates async support.
         */
        isAsync?: boolean;

        /**
         * If true, skips emission when rate limited rather than delaying.
         */
        skipSuppressedEmits?: boolean;
    }

    /**
     * An emit predicate may emit this value to force immediate emit.
     */
    export const now = "now";

    /**
     * The return value of an emit predicate.  "true" allows the event to emit as normal, "false" prevents the event
     * from emitting, and {@link now} forces immediate emit regardless of interval configuration.
     */
    export type EmitDirective = true | false | typeof now;

    /**
     * A predicate that may filter emits manually.
     */
    export interface EmitPredicate<T extends any[] = any[]> {
        (...payload: T): EmitDirective;
    }

    export interface Configuration<T extends any[] = any[], R extends MaybePromise<void> = void> extends Partial<
        State<T, R>
    > {}

    export const defaults: State = {
        emitAutomatically: true,
        suppressionEnabled: true,
        minimumEmitInterval: Seconds.one,
    };
}
