/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { BleError } from "#ble/Ble.js";
import { BleListeningClock } from "#common/BleListeningClock.js";
import { type BlePeripheral, BleScanner, type BleScannerClient } from "#common/BleScanner.js";
import { Bytes, createPromise, type Duration, Minutes, PromiseTimeoutError, Seconds } from "@matter/general";
import { VendorId } from "@matter/types";

const SERVICE_DATA_A = Bytes.fromHex("00c9067c11018000"); // D=1737, VP=4476+32769
const SERVICE_DATA_B = Bytes.fromHex("00e8037c11018000"); // D=1000, VP=4476+32769
const SERVICE_DATA_INVALID_VENDOR = Bytes.fromHex("00c906ffff018000"); // D=1737, VP=65535+32769

class MockBleScannerClient implements BleScannerClient {
    callback?: (peripheral: BlePeripheral, data: Bytes) => void;
    setDiscoveryCallback(callback: (peripheral: BlePeripheral, data: Bytes) => void) {
        this.callback = callback;
    }
    startScanningError?: Error;
    stopScanningError?: Error;

    readonly #listening = new BleListeningClock();

    get listeningTime(): Duration | undefined {
        return this.#listening.total;
    }

    /** Each call the scanner made, so a test can see whether transitions overlapped. */
    readonly scanCalls = new Array<"start" | "stop">();

    #startGate?: Promise<void>;
    #openStartGate?: () => void;
    #stopGate?: Promise<void>;
    #openStopGate?: () => void;

    async startScanning() {
        this.scanCalls.push("start");
        await this.#startGate;
        if (this.startScanningError) throw this.startScanningError;
        this.startListening();
    }

    async stopScanning() {
        this.scanCalls.push("stop");
        await this.#stopGate;
        this.stopListening();
        if (this.stopScanningError) throw this.stopScanningError;
    }

    /** Leaves the next `startScanning()` in flight, as a client waiting for its radio does. */
    holdStart() {
        const { promise, resolver } = createPromise<void>();
        this.#startGate = promise;
        this.#openStartGate = resolver;
    }

    releaseStart() {
        this.#startGate = undefined;
        this.#openStartGate?.();
        this.#openStartGate = undefined;
    }

    /** Leaves the next `stopScanning()` in flight, as a client whose radio reports its state asynchronously does. */
    holdStop() {
        const { promise, resolver } = createPromise<void>();
        this.#stopGate = promise;
        this.#openStopGate = resolver;
    }

    releaseStop() {
        this.#stopGate = undefined;
        this.#openStopGate?.();
        this.#openStopGate = undefined;
    }

    #scanning = false;

    get scanning() {
        return this.#scanning;
    }

    /** The radio scans, which for a real client is an event it receives rather than the request we made. */
    startListening() {
        this.#scanning = true;
        this.#listening.start();
    }

    /** The radio stopped, as when the adapter powers off under a scan we still believe is running. */
    stopListening() {
        this.#scanning = false;
        this.#listening.stop();
    }

    discover(address: string, data: Bytes) {
        this.callback!({ address }, data);
    }
}

/** A client of a transport that cannot tell how long it listened, such as one deduplicating advertisements. */
class MockOneShotBleScannerClient extends MockBleScannerClient {
    override get listeningTime() {
        return undefined;
    }
}

/** A client of a transport that can lose access to a peripheral, such as one routing through proxies. */
class MockProxyingBleScannerClient extends MockBleScannerClient {
    readonly unreachable = new Set<string>();

    isPeripheralReachable(address: string) {
        return !this.unreachable.has(address);
    }
}

/**
 * Lets a discovery reach its waiter: it starts scanning and evaluates the stored records before it
 * registers one, and an advertisement arriving while it is still starting up proves nothing.
 */
async function settleDiscovery() {
    for (let i = 0; i < 10; i++) {
        await MockTime.yield();
    }
}

/**
 * Scans the way a discovery does, because a record only ages while the scanner listens. Returns the stop function,
 * which ends the scan and the discovery it runs under.
 */
async function startScanning(scanner: BleScanner) {
    // An identifier no advertisement in this suite matches, so scanning is all this discovery contributes
    const discovery = scanner.findCommissionableDevicesContinuously({ productId: 1 }, () => {});
    await settleDiscovery();
    return async () => {
        // Ends the scan and leaves the scanner usable, unlike close()
        scanner.cancelCommissionableDeviceDiscovery({ productId: 1 });
        await discovery;
        await settleDiscovery();
    };
}

describe("BleScanner", () => {
    beforeEach(() => MockTime.reset());
    after(() => MockTime.disable());

    describe("service-data-based deduplication and aging", () => {
        it("merges repeat advertisements from the same peripheral into a single entry", () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            const devices = scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 });
            expect(devices).to.have.lengthOf(1);
            expect(devices[0].deviceIdentifier).to.equal("aa:aa:aa:aa:aa:aa");
        });

        it("keeps both entries when matching service data arrives from a second address within the stale window", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);
            const stopScanning = await startScanning(scanner);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            await MockTime.advance(Seconds(60));
            client.discover("bb:bb:bb:bb:bb:bb", SERVICE_DATA_A);
            await stopScanning();

            const devices = scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 });
            expect(devices).to.have.lengthOf(2);
            expect(devices[0].deviceIdentifier).to.equal("bb:bb:bb:bb:bb:bb");
            expect(devices[1].deviceIdentifier).to.equal("aa:aa:aa:aa:aa:aa");
        });

        it("replaces the existing entry when matching service data arrives after the stale window (address rotation)", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);
            const stopScanning = await startScanning(scanner);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            await MockTime.advance(Seconds(61));
            client.discover("bb:bb:bb:bb:bb:bb", SERVICE_DATA_A);
            await stopScanning();

            const devices = scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 });
            expect(devices).to.have.lengthOf(1);
            expect(devices[0].deviceIdentifier).to.equal("bb:bb:bb:bb:bb:bb");
            // Hiding a stale record is not enough: the rotated-away address must be gone
            expect(() => scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.throw();
        });

        it("drops a rotated-away address after elapsed time for a client that reports no listening time", async () => {
            const client = new MockOneShotBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Seconds(61));
            client.discover("bb:bb:bb:bb:bb:bb", SERVICE_DATA_A);

            expect(() => scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.throw();
        });

        it("keeps an entry whose device nobody listened for when matching service data arrives from a new address", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            let stopScanning = await startScanning(scanner);
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await stopScanning();

            await MockTime.advance(Seconds(120));

            stopScanning = await startScanning(scanner);
            client.discover("bb:bb:bb:bb:bb:bb", SERVICE_DATA_A);
            await stopScanning();

            expect(scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.exist;
            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 })).to.have.lengthOf(2);
        });

        it("keeps stale entry alive when it is refreshed before the rotation window elapses", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);
            const stopScanning = await startScanning(scanner);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Seconds(55));
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            await MockTime.advance(Seconds(55));
            client.discover("bb:bb:bb:bb:bb:bb", SERVICE_DATA_A);
            await stopScanning();

            const devices = scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 });
            expect(devices).to.have.lengthOf(2);
        });

        it("does not drop entries whose service data differs from the new advertisement", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const stopScanning = await startScanning(scanner);
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Seconds(120));

            client.discover("bb:bb:bb:bb:bb:bb", SERVICE_DATA_B);
            await stopScanning();

            expect(scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.exist;
            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1000 })).to.have.lengthOf(1);
        });

        it("stops offering a peripheral that has not advertised for the stale window", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);
            const stopScanning = await startScanning(scanner);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            await MockTime.advance(Seconds(60));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(1);

            await MockTime.advance(Seconds(1));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(0);

            await stopScanning();
        });

        it("keeps offering a peripheral while the radio does not scan, though we asked it to", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const stopScanning = await startScanning(scanner);
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            // The adapter powers off under the scan we still believe is running
            client.stopListening();
            await MockTime.advance(Seconds(3600));

            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(1);

            await stopScanning();
        });

        it("keeps offering a peripheral that has not advertised while nothing scans", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const stopScanning = await startScanning(scanner);
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await stopScanning();

            await MockTime.advance(Seconds(3600));

            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(1);
        });

        it("offers a stale peripheral again once it advertises again", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);
            const stopScanning = await startScanning(scanner);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Seconds(61));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(0);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(1);

            await stopScanning();
        });

        it("does not hand a discovery a peripheral that stopped advertising while an earlier scan ran", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const stopEarlierScan = await startScanning(scanner);
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Seconds(61));
            await stopEarlierScan();

            const candidates = new Array<string>();
            const discovery = scanner.findCommissionableDevicesContinuously(
                { shortDiscriminator: 6 },
                ({ deviceIdentifier }) => candidates.push(deviceIdentifier),
            );
            await settleDiscovery();

            expect(candidates).to.have.lengthOf(0);

            await scanner.close();
            await discovery;
        });

        it("hands a discovery a peripheral whose vendor ID is outside the valid range", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const candidates = new Array<string>();
            const discovery = scanner.findCommissionableDevicesContinuously(
                { longDiscriminator: 1737 },
                ({ deviceIdentifier }) => candidates.push(deviceIdentifier),
            );
            await settleDiscovery();

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_INVALID_VENDOR);
            await settleDiscovery();

            expect(candidates).to.have.lengthOf(1);

            await scanner.close();
            await discovery;
        });

        it("still resolves a stale peripheral for a channel open", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const stopScanning = await startScanning(scanner);
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Seconds(61));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(0);

            expect(scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.exist;

            await stopScanning();
        });

        it("stops offering a peripheral that goes stale while a discovery runs", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const candidates = new Array<string>();
            const discovery = scanner.findCommissionableDevicesContinuously(
                { shortDiscriminator: 6 },
                ({ deviceIdentifier }) => candidates.push(deviceIdentifier),
            );
            await settleDiscovery();

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();
            expect(candidates).to.deep.equal(["aa:aa:aa:aa:aa:aa"]);

            await MockTime.advance(Seconds(61));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(0);

            await scanner.close();
            await discovery;
        });

        it("forgets a peripheral of a client that reports no listening time 15 minutes after it was seen outside a scan", async () => {
            const client = new MockOneShotBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Minutes(15));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(1);

            await MockTime.advance(Seconds(1));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(0);
            expect(() => scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.throw(BleError);
        });

        it("forgets a peripheral silent for 15 minutes of listening", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);
            const stopScanning = await startScanning(scanner);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Minutes(15));
            scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 });
            expect(scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.exist;

            await MockTime.advance(Seconds(1));
            scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 });
            expect(() => scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.throw(BleError);

            await stopScanning();
        });

        it("keeps a peripheral of a client that reports no listening time while a scan runs, and forgets it 15 minutes after", async () => {
            const client = new MockOneShotBleScannerClient();
            const scanner = new BleScanner(client);
            const stopScanning = await startScanning(scanner);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Minutes(30));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(1);

            await stopScanning();
            await MockTime.advance(Minutes(15));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(1);

            await MockTime.advance(Seconds(1));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(0);
            expect(() => scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.throw(BleError);
        });

        it("ages a peripheral of a client that reports no listening time from its report after the last scan", async () => {
            const client = new MockOneShotBleScannerClient();
            const scanner = new BleScanner(client);
            const stopScanning = await startScanning(scanner);
            await stopScanning();

            await MockTime.advance(Minutes(10));
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            await MockTime.advance(Minutes(15));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(1);

            await MockTime.advance(Seconds(1));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(0);
        });

        it("ends the scan of a discovery whose callback throws", async () => {
            const client = new MockOneShotBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            const discovery = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 6 }, () => {
                throw new Error("callback failed");
            });
            await expect(discovery).rejectedWith("callback failed");
            expect(client.scanCalls).deep.equal(["start", "stop"]);
            expect(client.scanning).false;

            client.discover("bb:bb:bb:bb:bb:bb", SERVICE_DATA_B);
            await MockTime.advance(Minutes(16));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 3 })).to.have.lengthOf(0);
        });

        it("keeps a peripheral of a client that reports no listening time while its scan is still starting", async () => {
            const client = new MockOneShotBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Minutes(15));

            client.holdStart();
            const discovery = scanner.findCommissionableDevicesContinuously({ productId: 1 }, () => {});
            await MockTime.advance(Seconds(5));
            expect(scanner.getDiscoveredCommissionableDevices({ shortDiscriminator: 6 })).to.have.lengthOf(1);

            client.releaseStart();
            await settleDiscovery();
            scanner.cancelCommissionableDeviceDiscovery({ productId: 1 });
            await discovery;
        });

        it("forgets an aged-out peripheral when another one advertises", async () => {
            const client = new MockOneShotBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Minutes(16));
            client.discover("bb:bb:bb:bb:bb:bb", SERVICE_DATA_B);

            expect(() => scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.throw(BleError);
            expect(scanner.getDiscoveredDevice("bb:bb:bb:bb:bb:bb")).to.exist;
        });
    });

    describe("forgetCommissionedDevice", () => {
        it("keeps offering another device advertising identical service data", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            // Two devices of one model share a discriminator, so their service data is identical
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Seconds(10));
            client.discover("bb:bb:bb:bb:bb:bb", SERVICE_DATA_A);

            scanner.forgetCommissionedDevice([{ type: "ble", peripheralAddress: "bb:bb:bb:bb:bb:bb" }]);

            const devices = scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 });
            expect(devices).to.have.lengthOf(1);
            expect(devices[0].deviceIdentifier).to.equal("aa:aa:aa:aa:aa:aa");
        });

        it("ignores addresses of another transport", () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            scanner.forgetCommissionedDevice([{ type: "udp", ip: "fe80::1", port: 5540 }]);

            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 })).to.have.lengthOf(1);
        });

        it("stops offering a peripheral that was commissioned", () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            client.discover("bb:bb:bb:bb:bb:bb", SERVICE_DATA_B);

            scanner.forgetCommissionedDevice([{ type: "ble", peripheralAddress: "aa:aa:aa:aa:aa:aa" }]);

            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 })).to.have.lengthOf(0);
            expect(() => scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.throw("No device found");
            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1000 })).to.have.lengthOf(1);
        });

        it("offers a forgotten peripheral again once it advertises again", () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            scanner.forgetCommissionedDevice([{ type: "ble", peripheralAddress: "aa:aa:aa:aa:aa:aa" }]);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 })).to.have.lengthOf(1);
        });

        it("forgets the BLE record of a device commissioned over another transport", () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            client.discover("bb:bb:bb:bb:bb:bb", SERVICE_DATA_B);

            scanner.forgetCommissionedDevice([{ type: "udp", ip: "fe80::1", port: 5540 }], {
                D: 1737,
                VP: "4476+32769",
            });

            expect(() => scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.throw("No device found");
            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1000 })).to.have.lengthOf(1);
        });

        it("matches an identity that names only the vendor", () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            scanner.forgetCommissionedDevice([], { D: 1737, VP: "4476" });

            expect(() => scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.throw("No device found");
        });

        it("keeps a record whose vendor or product differs from the identity", () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            scanner.forgetCommissionedDevice([], { D: 1737, VP: "4477+32769" });
            scanner.forgetCommissionedDevice([], { D: 1737, VP: "4476+32770" });
            scanner.forgetCommissionedDevice([], { D: 1737, VP: "4477" });

            expect(scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.exist;
        });
    });

    describe("reachability", () => {
        it("stops offering a peripheral the transport can no longer reach", () => {
            const client = new MockProxyingBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 })).to.have.lengthOf(1);

            client.unreachable.add("aa:aa:aa:aa:aa:aa");

            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 })).to.have.lengthOf(0);
        });

        it("refuses to hand out a peripheral the transport can no longer reach", () => {
            const client = new MockProxyingBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            client.unreachable.add("aa:aa:aa:aa:aa:aa");

            expect(() => scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.throw("is currently not reachable");
        });

        it("offers a peripheral again once the transport reaches it again", () => {
            const client = new MockProxyingBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            client.unreachable.add("aa:aa:aa:aa:aa:aa");
            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 })).to.have.lengthOf(0);

            client.unreachable.delete("aa:aa:aa:aa:aa:aa");

            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 })).to.have.lengthOf(1);
            expect(scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.exist;
        });

        it("keeps a one-shot discovery waiting while only unreachable peripherals advertise", async () => {
            const client = new MockProxyingBleScannerClient();
            const scanner = new BleScanner(client);
            client.unreachable.add("aa:aa:aa:aa:aa:aa");

            let settled = false;
            const discovery = scanner
                .findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10))
                .then(devices => {
                    settled = true;
                    return devices;
                });

            await settleDiscovery();
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();
            expect(settled).to.equal(false);

            await MockTime.advance(Seconds(11));
            expect(await discovery).to.have.lengthOf(0);
        });

        it("ends a one-shot discovery as soon as a reachable peripheral advertises", async () => {
            const client = new MockProxyingBleScannerClient();
            const scanner = new BleScanner(client);

            const discovery = scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10));
            await settleDiscovery();

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            expect(await discovery).to.have.lengthOf(1);
        });

        it("purges an unreachable cached peripheral when a discovery asks to ignore existing records", async () => {
            const client = new MockProxyingBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            client.unreachable.add("aa:aa:aa:aa:aa:aa");

            const discovery = scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10), true);
            await settleDiscovery();

            // The purged record must not come back through a reachability change alone.
            client.unreachable.delete("aa:aa:aa:aa:aa:aa");
            await MockTime.advance(Seconds(11));

            expect(await discovery).to.have.lengthOf(0);
            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 })).to.have.lengthOf(0);
        });

        it("purges a stale cached peripheral when a discovery asks to ignore existing records", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);
            const stopScanning = await startScanning(scanner);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await MockTime.advance(Seconds(61));
            await stopScanning();

            const discovery = scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10), true);
            await settleDiscovery();
            await MockTime.advance(Seconds(11));

            expect(await discovery).to.have.lengthOf(0);
            expect(() => scanner.getDiscoveredDevice("aa:aa:aa:aa:aa:aa")).to.throw();
        });

        it("hands a running discovery a peripheral the transport reaches again", async () => {
            const client = new MockProxyingBleScannerClient();
            const scanner = new BleScanner(client);

            const candidates = new Array<string>();
            const discovery = scanner.findCommissionableDevicesContinuously(
                { longDiscriminator: 1737 },
                ({ deviceIdentifier }) => candidates.push(deviceIdentifier),
            );
            await settleDiscovery();

            client.unreachable.add("aa:aa:aa:aa:aa:aa");
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();
            expect(candidates).to.have.lengthOf(0);

            client.unreachable.delete("aa:aa:aa:aa:aa:aa");
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();

            expect(candidates).to.deep.equal(["aa:aa:aa:aa:aa:aa"]);

            await scanner.close();
            await discovery;
        });

        it("hands a discovery a peripheral that became unreachable before the discovery started", async () => {
            const client = new MockProxyingBleScannerClient();
            const scanner = new BleScanner(client);

            // Discovered through a transport that is gone by the time commissioning starts, which is what a BLE
            // proxy power-cycled between two commissioning runs looks like.
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            client.unreachable.add("aa:aa:aa:aa:aa:aa");

            const candidates = new Array<string>();
            const discovery = scanner.findCommissionableDevicesContinuously(
                { longDiscriminator: 1737 },
                ({ deviceIdentifier }) => candidates.push(deviceIdentifier),
            );
            await settleDiscovery();
            expect(candidates).to.have.lengthOf(0);

            client.unreachable.delete("aa:aa:aa:aa:aa:aa");
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();

            expect(candidates).to.deep.equal(["aa:aa:aa:aa:aa:aa"]);

            await scanner.close();
            await discovery;
        });

        it("offers a peripheral once however often it advertises", async () => {
            const client = new MockProxyingBleScannerClient();
            const scanner = new BleScanner(client);

            const candidates = new Array<string>();
            const discovery = scanner.findCommissionableDevicesContinuously(
                { longDiscriminator: 1737 },
                ({ deviceIdentifier }) => candidates.push(deviceIdentifier),
            );
            await settleDiscovery();

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();

            expect(candidates).to.deep.equal(["aa:aa:aa:aa:aa:aa"]);

            await scanner.close();
            await discovery;
        });

        it("keeps offering peripherals for a client that states no reachability", () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            expect(scanner.getDiscoveredCommissionableDevices({ longDiscriminator: 1737 })).to.have.lengthOf(1);
        });
    });

    describe("timeout", () => {
        it("keeps the deadline of a continuous discovery across a wall-clock step", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            let settled = false;
            const discovery = scanner
                .findCommissionableDevicesContinuously({ longDiscriminator: 1737 }, () => {}, Seconds(5))
                .then(() => {
                    settled = true;
                });
            await settleDiscovery();

            MockTime.stepWallClock(-10_000);
            await MockTime.advance(Seconds(4));
            // The advertisement wakes the discovery, which then derives its remaining time from the deadline
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();
            expect(settled).equal(false);

            await MockTime.advance(Seconds(2));
            await discovery;
        });
    });

    describe("overlapping discoveries", () => {
        it("fails every discovery waiting on a scan that cannot start", async () => {
            const client = new MockBleScannerClient();
            client.startScanningError = new Error("start failed");
            const scanner = new BleScanner(client);

            const first = scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10));
            const second = scanner.findCommissionableDevices({ longDiscriminator: 1000 }, Seconds(10));

            await expect(first).to.be.rejectedWith("start failed");
            await expect(second).to.be.rejectedWith("start failed");
        });

        it("scans again for a later discovery after a scan could not start", async () => {
            const client = new MockBleScannerClient();
            client.startScanningError = new Error("start failed");
            const scanner = new BleScanner(client);

            await expect(
                scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10)),
            ).to.be.rejectedWith("start failed");

            client.startScanningError = undefined;
            const discovery = scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10));
            await settleDiscovery();

            expect(client.scanning).to.equal(true);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            expect(await discovery).to.have.lengthOf(1);
            await settleDiscovery();
            // The failed start left the radio in an unknown state, so it is stopped at once
            expect(client.scanCalls).to.deep.equal(["start", "stop", "start", "stop"]);
            expect(client.scanning).to.equal(false);
        });

        it("stops the scan once a one-shot discovery found its device", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const discovery = scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10));
            await settleDiscovery();
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            expect(await discovery).to.have.lengthOf(1);
            await settleDiscovery();
            expect(client.scanning).to.equal(false);
        });

        it("hands a one-shot discovery an advertisement that arrived while its scan started", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.holdStart();
            let settled = false;
            const discovery = scanner
                .findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10))
                .then(found => {
                    settled = true;
                    return found;
                });
            await settleDiscovery();
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            client.releaseStart();
            await settleDiscovery();

            // No virtual time passed, so the discovery did not wait out its timeout
            expect(settled).to.equal(true);
            expect(await discovery).to.have.lengthOf(1);
        });

        it("fails a discovery whose scan does not start in time and serves the next one", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.holdStart();
            const stuck = scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(60));
            const failed = expect(stuck).to.be.rejectedWith(PromiseTimeoutError);
            await settleDiscovery();
            await MockTime.advance(Seconds(11));
            await failed;

            client.releaseStart();
            const discovery = scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10));
            await settleDiscovery();
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            expect(await discovery).to.have.lengthOf(1);
        });

        it("fails a discovery that still runs when restarting its scan fails as another ends", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const { promise: ending, resolver: end } = createPromise<void>();
            const ended = scanner.findCommissionableDevicesContinuously(
                { shortDiscriminator: 6 },
                () => {},
                undefined,
                ending,
            );
            const remaining = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 7 }, () => {});
            const remainingFailed = expect(remaining).to.be.rejectedWith("restart failed");
            await settleDiscovery();

            client.startScanningError = new BleError("restart failed");
            end();

            // The restart is the remaining discovery's concern, so the ending one still ends normally
            expect(await ended).to.deep.equal([]);
            await remainingFailed;
        });

        it("still stops the radio once the discoveries a failed start ended are gone", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);
            const running = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 6 }, () => {});
            const runningFailed = expect(running).to.be.rejectedWith("start failed");
            await settleDiscovery();

            client.startScanningError = new BleError("start failed");
            await expect(
                scanner.findCommissionableDevices({ longDiscriminator: 1000 }, Seconds(10)),
            ).to.be.rejectedWith("start failed");
            await runningFailed;
            await settleDiscovery();

            expect(client.scanCalls.at(-1)).to.equal("stop");
            expect(client.scanning).to.equal(false);
        });

        it("stops the radio after the only discovery's scan could not start", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.startScanningError = new BleError("start failed");
            await expect(
                scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10)),
            ).to.be.rejectedWith("start failed");
            await settleDiscovery();

            expect(client.scanCalls).to.deep.equal(["start", "stop"]);
        });

        it("keeps a discovery's result when stopping its scan fails", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const discovery = scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(10));
            await settleDiscovery();
            client.stopScanningError = new BleError("stop failed");
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            expect(await discovery).to.have.lengthOf(1);
        });

        it("closes even when the client's stop never settles", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);
            const discovery = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 6 }, () => {});
            await settleDiscovery();

            client.holdStop();
            const closed = expect(scanner.close()).to.be.rejectedWith(PromiseTimeoutError);
            await settleDiscovery();
            await MockTime.advance(Seconds(11));

            await closed;
            await discovery;
        });

        it("does not scan for a discovery started after the scanner closed", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);
            await scanner.close();

            const discovery = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 6 }, () => {});
            await settleDiscovery();
            await discovery;

            expect(client.scanCalls).to.not.include("start");
        });

        it("returns a one-shot discovery started after the scanner closed at once", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);
            await scanner.close();

            let settled = false;
            const discovery = scanner
                .findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(60))
                .then(found => {
                    settled = true;
                    return found;
                });
            await settleDiscovery();

            // No virtual time passed, so the discovery did not wait out its timeout
            expect(settled).to.equal(true);
            expect(await discovery).to.deep.equal([]);
            expect(client.scanCalls).to.not.include("start");
        });

        it("ends a one-shot discovery that is canceled", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const discovery = scanner.findCommissionableDevices({ longDiscriminator: 1737 }, Seconds(60));
            await settleDiscovery();
            scanner.cancelCommissionableDeviceDiscovery({ longDiscriminator: 1737 });

            expect(await discovery).to.deep.equal([]);
            await settleDiscovery();
            expect(client.scanning).to.equal(false);
        });

        it("starts the next scan only once the previous stop finished", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const first = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 6 }, () => {});
            await settleDiscovery();

            client.holdStop();
            scanner.cancelCommissionableDeviceDiscovery({ shortDiscriminator: 6 });
            await settleDiscovery();

            const second = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 7 }, () => {});
            await settleDiscovery();

            // The stop is still in flight, so the radio is not asked to start again yet
            expect(client.scanCalls).to.deep.equal(["start", "stop"]);

            client.releaseStop();
            await first;
            await settleDiscovery();

            expect(client.scanCalls).to.deep.equal(["start", "stop", "start"]);
            expect(client.scanning).to.equal(true);

            await scanner.close();
            await second;
        });

        it("leaves no scan running when it closes while one is starting", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            client.holdStart();
            const discovery = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 6 }, () => {});
            await settleDiscovery();

            const closed = scanner.close();
            await settleDiscovery();

            client.releaseStart();
            await closed;
            await discovery;

            expect(client.scanCalls).to.deep.equal(["start", "stop"]);
            expect(client.scanning).to.equal(false);
        });

        it("asks the client to scan again after its radio stopped on its own", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const first = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 6 }, () => {});
            await settleDiscovery();

            // The adapter power-cycles: the radio stops without the scanner asking for it
            client.stopListening();

            const second = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 7 }, () => {});
            await settleDiscovery();

            expect(client.scanning).to.equal(true);

            await scanner.close();
            await first;
            await second;
        });

        it("keeps scanning for a discovery that still runs when another ends", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const candidates = new Array<string>();
            const running = scanner.findCommissionableDevicesContinuously(
                { shortDiscriminator: 6 },
                ({ deviceIdentifier }) => candidates.push(deviceIdentifier),
            );
            const ending = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 7 }, () => {});
            await settleDiscovery();
            expect(client.scanning).to.equal(true);

            scanner.cancelCommissionableDeviceDiscovery({ shortDiscriminator: 7 });
            await ending;

            expect(client.scanning).to.equal(true);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();
            expect(candidates).to.deep.equal(["aa:aa:aa:aa:aa:aa"]);

            scanner.cancelCommissionableDeviceDiscovery({ shortDiscriminator: 6 });
            await running;

            expect(client.scanning).to.equal(false);
        });
    });

    describe("discoveries for one identifier", () => {
        it("hands an advertisement to every discovery waiting for it", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const first = new Array<string>();
            const second = new Array<string>();
            const firstDiscovery = scanner.findCommissionableDevicesContinuously(
                { shortDiscriminator: 6 },
                ({ deviceIdentifier }) => first.push(deviceIdentifier),
            );
            const secondDiscovery = scanner.findCommissionableDevicesContinuously(
                { shortDiscriminator: 6 },
                ({ deviceIdentifier }) => second.push(deviceIdentifier),
            );
            await settleDiscovery();

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();

            expect(first).to.deep.equal(["aa:aa:aa:aa:aa:aa"]);
            expect(second).to.deep.equal(["aa:aa:aa:aa:aa:aa"]);

            await scanner.close();
            await firstDiscovery;
            await secondDiscovery;
        });

        it("ends one discovery on its timeout and leaves the other waiting", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const candidates = new Array<string>();
            const running = scanner.findCommissionableDevicesContinuously(
                { shortDiscriminator: 6 },
                ({ deviceIdentifier }) => candidates.push(deviceIdentifier),
            );
            const expiring = scanner.findCommissionableDevices({ shortDiscriminator: 6 }, Seconds(10));
            await settleDiscovery();

            await MockTime.advance(Seconds(11));
            expect(await expiring).to.have.lengthOf(0);

            // The discovery without a timeout still runs, and the radio still scans for it
            expect(client.scanning).to.equal(true);
            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();
            expect(candidates).to.deep.equal(["aa:aa:aa:aa:aa:aa"]);

            await scanner.close();
            await running;
        });

        it("does not end a discovery when another discovery's timeout expires", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const shortWait = scanner.findCommissionableDevices({ shortDiscriminator: 6 }, Seconds(10));
            const longWait = scanner.findCommissionableDevices({ shortDiscriminator: 6 }, Seconds(60));
            let longWaitSettled = false;
            const trackedLongWait = longWait.then(devices => {
                longWaitSettled = true;
                return devices;
            });
            await settleDiscovery();

            await MockTime.advance(Seconds(11));
            expect(await shortWait).to.have.lengthOf(0);
            await settleDiscovery();

            expect(longWaitSettled).to.equal(false);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            expect(await trackedLongWait).to.have.lengthOf(1);
        });

        it("hands an advertisement to discoveries that ask for the device differently", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const byLong = new Array<string>();
            const byShort = new Array<string>();
            const longDiscovery = scanner.findCommissionableDevicesContinuously(
                { longDiscriminator: 1737 },
                ({ deviceIdentifier }) => byLong.push(deviceIdentifier),
            );
            const shortDiscovery = scanner.findCommissionableDevicesContinuously(
                { shortDiscriminator: 6 },
                ({ deviceIdentifier }) => byShort.push(deviceIdentifier),
            );
            await settleDiscovery();

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await settleDiscovery();

            expect(byLong).to.deep.equal(["aa:aa:aa:aa:aa:aa"]);
            expect(byShort).to.deep.equal(["aa:aa:aa:aa:aa:aa"]);

            await scanner.close();
            await longDiscovery;
            await shortDiscovery;
        });

        it("hands an advertisement to discoveries by vendor, product and without identifier", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const found = new Array<string>();
            const identifiers = [
                { vendorId: VendorId(4476), productId: 32769 },
                { productId: 32769 },
                { vendorId: VendorId(4476) },
                {},
            ];
            const discoveries = identifiers.map(identifier =>
                scanner.findCommissionableDevices(identifier, Seconds(10)).then(devices => {
                    found.push(...devices.map(({ deviceIdentifier }) => deviceIdentifier));
                }),
            );
            await settleDiscovery();

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);
            await Promise.all(discoveries);

            expect(found).to.deep.equal(new Array(4).fill("aa:aa:aa:aa:aa:aa"));
        });

        it("ends only the canceled discovery when another waits for the same identifier", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const canceling = new AbortController();
            const canceled = scanner.findCommissionableDevicesContinuously(
                { shortDiscriminator: 6 },
                () => {},
                undefined,
                new Promise<void>(resolve => canceling.signal.addEventListener("abort", () => resolve())),
            );
            const waiting = scanner.findCommissionableDevices({ shortDiscriminator: 6 }, Seconds(60));
            let waitingSettled = false;
            const trackedWaiting = waiting.then(devices => {
                waitingSettled = true;
                return devices;
            });
            await settleDiscovery();

            canceling.abort();
            await canceled;
            await settleDiscovery();

            expect(waitingSettled).to.equal(false);

            client.discover("aa:aa:aa:aa:aa:aa", SERVICE_DATA_A);

            expect(await trackedWaiting).to.have.lengthOf(1);
        });

        it("ends every discovery for an identifier that is canceled", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            const first = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 6 }, () => {});
            const second = scanner.findCommissionableDevicesContinuously({ shortDiscriminator: 6 }, () => {});
            await settleDiscovery();

            scanner.cancelCommissionableDeviceDiscovery({ shortDiscriminator: 6 });

            await first;
            await second;
            await settleDiscovery();

            expect(client.scanning).to.equal(false);
        });
    });

    describe("close", () => {
        it("settles a timeout-less continuous discovery driven by an external cancel signal", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            // Mirrors Discovery.ts: no timeout, external cancelSignal that never resolves during shutdown.
            const cancelSignal = new Promise<void>(() => {});

            let settled = false;
            const discovery = scanner
                .findCommissionableDevicesContinuously({ longDiscriminator: 1737 }, () => {}, undefined, cancelSignal)
                .then(() => (settled = true));

            await Promise.resolve();
            expect(settled).to.equal(false);

            await scanner.close();
            await discovery;

            expect(settled).to.equal(true);
        });

        it("settles a timeout-less continuous discovery with an internal cancel signal", async () => {
            const client = new MockBleScannerClient();
            const scanner = new BleScanner(client);

            let settled = false;
            const discovery = scanner
                .findCommissionableDevicesContinuously({ longDiscriminator: 1737 }, () => {})
                .then(() => (settled = true));

            await Promise.resolve();
            expect(settled).to.equal(false);

            await scanner.close();
            await discovery;

            expect(settled).to.equal(true);
        });

        it("releases waiters and rethrows when the client fails to stop scanning", async () => {
            const client = new MockBleScannerClient();
            client.stopScanningError = new Error("stop failed");
            const scanner = new BleScanner(client);

            // Would hang (mocha timeout) if close() left the waiter orphaned on the closeClient() throw.
            const discovery = scanner.findCommissionableDevicesContinuously({ longDiscriminator: 1737 }, () => {});

            await Promise.resolve();

            // close() owns the stop once it runs, so it alone reports the failure and the discovery simply ends
            await expect(scanner.close()).to.be.rejectedWith("stop failed");
            expect(await discovery).to.have.lengthOf(0);
        });
    });
});
