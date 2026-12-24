/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { DnsRecordType, type SrvRecordValue } from "#codec/DnsCodec.js";
import { Diagnostic } from "#log/Diagnostic.js";
import { type AddressLifespan, ServerAddress, type ServerAddressIp } from "#net/ServerAddress.js";
import { ServerAddressSet } from "#net/ServerAddressSet.js";
import type { Duration } from "#time/Duration.js";
import { Time } from "#time/Time.js";
import { Abort } from "#util/Abort.js";
import { Bytes } from "#util/Bytes.js";
import { AsyncObservable, AsyncObservableValue, ObserverGroup } from "#util/Observable.js";
import type { DnssdName } from "./DnssdName.js";
import type { DnssdNames } from "./DnssdNames.js";
import type { DnssdParameters } from "./DnssdParameters.js";
import { IpServiceStatus } from "./IpServiceStatus.js";

/**
 * A service addressable by IP that updates as {@link DnssdNames} change.
 */
export class IpService {
    readonly #name: DnssdName;
    readonly #via: string;
    readonly #names: DnssdNames;
    readonly #observers = new ObserverGroup(this);
    readonly #services = new Map<string, Service>();
    readonly #changed = new AsyncObservable<[]>();
    readonly #addresses = ServerAddressSet<ServerAddressIp>();
    #status = new IpServiceStatus(this);
    #notified?: Promise<void>;
    #parameterSignature: string;

    constructor(name: string, via: string, names: DnssdNames) {
        this.#name = names.get(name);
        this.#names = names;
        this.#via = Diagnostic.via(via);
        this.#observers.on(this.#name, this.#onServiceChanged);

        for (const record of this.#name.records) {
            const service = serviceOf(record);
            if (!service) {
                continue;
            }

            this.#updateService(record.ttl, service);
        }

        this.#parameterSignature = parameterSignatureOf(this.parameters);
    }

    /**
     * The DNS-SD name.
     */
    get name() {
        return this.#name;
    }

    /**
     * Other DNS-SD names.
     */
    get names() {
        return this.#names;
    }

    /**
     * Identifier used for logging.
     */
    get via() {
        return this.#via;
    }

    /**
     * Status details of the service.
     */
    get status() {
        return this.#status;
    }

    /**
     * Release resources.
     */
    async close() {
        this.#observers.close();
        await this.#status.close();
        if (this.#notified) {
            await this.#notified;
        }
    }

    /**
     * Known addresses.
     */
    get addresses() {
        return this.#addresses;
    }

    /**
     * Whether a TXT record of the service is known, even one without keys.
     */
    get hasTxtRecord() {
        for (const record of this.#name.records) {
            if (record.recordType === DnsRecordType.TXT) {
                return true;
            }
        }
        return false;
    }

    /**
     * Values from TXT records.
     */
    get parameters(): DnssdParameters {
        return this.#name.parameters;
    }

    /**
     * Emits when the service changes.
     */
    get changed() {
        return this.#changed;
    }

    map<T>(fn: (addr: ServerAddressIp) => T): T[] {
        return [...this.addresses].map(fn);
    }

    /**
     * Stream address updates, starting with initial set of addresses.
     *
     * Outputs addresses in priority order so the stream may be used directly for establishing new connections.
     *
     * If no addresses are present, triggers discovery using standard MDNS backoff schedule.
     */
    async *addressChanges({
        abort,
        order = ServerAddressSet.compareDesirability,
    }: {
        abort?: AbortSignal;
        order?: ServerAddressSet.Comparator;
        ipv4?: boolean;
    } = {}): AsyncGenerator<{ kind: "add" | "delete"; address: ServerAddressIp }> {
        let knownAddresses = new Set<ServerAddressIp>();

        // Implement change detection
        const dirty = new AsyncObservableValue<[isDirty: boolean]>();
        using _changed = this.changed.use(() => dirty.emit(true));

        loop: while (true) {
            // Collect and order addresses; do not use return from resolve() to avoid race condition with dirty
            // observation
            dirty.emit(false);
            const addresses = ServerAddressSet(this.addresses, order);

            // Enqueue new addresses
            let changes = new Array<IpService.AddressChange>();
            const oldKnownAddresses = knownAddresses;
            knownAddresses = new Set();
            for (const address of addresses) {
                knownAddresses.add(address);

                if (oldKnownAddresses.has(address)) {
                    oldKnownAddresses.delete(address);
                    continue;
                }

                changes.push({ kind: "add", address });
            }

            // Enqueue deleted addresses
            if (oldKnownAddresses.size) {
                const deletedAddresses = [...oldKnownAddresses.values()];
                const deletes = deletedAddresses.map(address => ({ kind: "delete", address }) as const);
                changes = [...deletes, ...changes];
            }

            // Output
            for (const change of changes) {
                yield change;

                // Abort if aborted
                if (Abort.is(abort)) {
                    return;
                }

                // Restart if changed
                if (dirty.value) {
                    continue loop;
                }
            }

            // All addresses emitted; wait for change
            await Abort.race(abort, dirty);
            if (Abort.is(abort)) {
                return;
            }
        }
    }

    #onServiceChanged = async ({ updated, deleted }: DnssdName.Changes) => {
        // The address-change path never observes TXT records, so detect parameter changes here.
        let txtUpdated = false;
        let txtSuperseded = false;

        if (updated) {
            for (const record of updated) {
                const service = serviceOf(record);
                if (service) {
                    this.#updateService(record.ttl, service);
                } else if (record.recordType === DnsRecordType.TXT) {
                    txtUpdated = true;
                }
            }
        }

        if (deleted) {
            for (const record of deleted) {
                const service = serviceOf(record);
                if (service) {
                    this.#deleteService(service);
                } else if (record.recordType === DnsRecordType.TXT && this.#isSuperseded(record)) {
                    txtSuperseded = true;
                }
            }
        }

        // A deleted TXT record that a newer one superseded may change the parameters; when the newest TXT record expires,
        // keep the last known parameters as the best assumption
        if (txtUpdated || txtSuperseded) {
            const signature = parameterSignatureOf(this.parameters);
            if (signature !== this.#parameterSignature) {
                this.#parameterSignature = signature;
                this.#notify();
            }
        }
    };

    #isSuperseded(deleted: DnssdName.Record) {
        for (const record of this.#name.records) {
            if (record.recordType === DnsRecordType.TXT && record.installedAt > deleted.installedAt) {
                return true;
            }
        }
        return false;
    }

    #updateService(ttl: Duration, { target, port, priority, weight }: SrvRecordValue) {
        const key = hostKeyOf(target, port);
        let service = this.#services.get(key);

        if (service) {
            service.discoveredAt = Time.nowMs;
            service.ttl = ttl;
            service.port = port;
            service.priority = priority;
            service.weight = weight;
            return;
        }

        service = {
            name: this.#names.get(target),
            discoveredAt: Time.nowMs,
            ttl,
            port,
            priority,
            weight,
            onChange: changes => this.#onAddressChanged(service!, changes),
        };

        this.#observers.on(service.name, service.onChange);

        this.#onAddressChanged(service, { name: service.name, updated: [...service.name.records] });

        this.#services.set(key, service);
    }

    #deleteService({ target, port }: SrvRecordValue) {
        const key = hostKeyOf(target, port);
        const service = this.#services.get(key);

        if (!service) {
            return;
        }

        this.#services.delete(key);

        this.#observers.off(service.name, service.onChange);

        this.#onAddressChanged(service, { name: service.name, deleted: [...service.name.records] });

        return;
    }

    #onAddressChanged = (service: Service, { updated, deleted }: DnssdName.Changes) => {
        if (updated) {
            for (const record of updated) {
                const ip = ipOf(record);
                if (ip !== undefined) {
                    this.#updateAddress(service, ip);
                }
            }
        }
        if (deleted) {
            for (const record of deleted) {
                const ip = ipOf(record);
                if (ip !== undefined) {
                    this.#deleteAddress(service, ip);
                }
            }
        }
    };

    #updateAddress(service: Service, ip: string) {
        const address: ServerAddressIp = { ip, port: service.port };

        if (this.#addresses.has(address)) {
            return;
        }

        this.#addresses.add(address);

        // Set status to reachable any time we add a new address
        this.#status.isReachable = true;

        this.#notify();
    }

    #deleteAddress(service: Service, ip: string) {
        const address: ServerAddressIp = { ip, port: service.port };

        if (!this.#addresses.has(address)) {
            return;
        }

        this.#addresses.delete(address);

        this.#notify();
    }

    #notify = () => {
        if (this.#notified) {
            return;
        }

        // We notify asynchronously so changes coalesce
        this.#notified = this.#emitNotification();
    };

    async #emitNotification() {
        await Time.sleep("discovery service coalescence", 0);
        this.#notified = undefined;
        await this.changed.emit();
    }
}

export namespace IpService {
    export interface AddressChange {
        kind: "add" | "delete";
        address: ServerAddressIp;
    }
}

interface Service extends AddressLifespan {
    name: DnssdName;
    priority: number;
    weight: number;
    port: number;
    onChange(changes: DnssdName.Changes): void;
}

function serviceOf(record: DnssdName.Record) {
    if (record.recordType !== DnsRecordType.SRV) {
        return;
    }

    return record.value;
}

function parameterSignatureOf(parameters: DnssdParameters): string {
    return [...parameters.keys()]
        .sort()
        .map(key => `${key}=${Bytes.toHex(parameters.raw(key)!)}`)
        .join("\0");
}

function hostKeyOf(name: string, port: number) {
    return `${name}:${port}`;
}

function ipOf(record: DnssdName.Record): string | undefined {
    if (record.recordType === DnsRecordType.A) {
        return record.value;
    }
    if (record.recordType === DnsRecordType.AAAA) {
        // fe80::/10 unicast needs a zone to route; attach the receive interface when it isn't already encoded.
        if (
            record.sourceIntf !== undefined &&
            ServerAddress.isIpv6LinkLocal(record.value) &&
            !record.value.includes("%")
        ) {
            return `${record.value}%${record.sourceIntf}`;
        }
        return record.value;
    }
    return undefined;
}
