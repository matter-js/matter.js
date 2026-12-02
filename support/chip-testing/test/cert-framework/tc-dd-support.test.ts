/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    DiscoveryAggregateError,
    DeviceNotDiscoveredError,
    ImplementationError,
    InternalError,
    Millis,
    NoDiscoveryTransportError,
    UnexpectedDataError,
} from "@matter/main";
import type {
    BackchannelCommand,
    CertDevice,
    CertNodeApi,
    CertNodeRef,
    CertStepContext,
    CheckRecord,
    CommissioningTarget,
    ControllerAdapter,
    DeviceExitInfo,
    DiscoveredCommissionableNode,
    DeviceFlavor,
} from "@matter/testing";
import {
    LineQueue,
    LogFollower,
    PicsFile,
    replaceControllerAdapterRegistrationForTesting,
    UnsupportedByControllerError,
    resolveControllerSelection,
} from "@matter/testing";
import { expect } from "chai";
import { env } from "node:process";
import { ChipToolCommandError } from "../../src/cert/ChipToolControllerAdapter.js";
import { MdnsControl, type checkMdns } from "../../src/cert/mdns-check.js";
import { OnboardingPayloadRefusedError } from "../../src/cert/onboarding-payload.js";
import { MatterServerCommandError } from "../../src/matter-server/matter-server-client.js";
import type { ManualPairingCodeParts, TransitionMark } from "../cert/tc-dd-support.js";
import {
    checkGeneratedManualCode,
    chipToolDiscoveryGaveUp,
    chipToolGaveUpOrPaseFailed,
    checkGeneratedPayload,
    commissionByManualCode,
    commissionChecked,
    commissionByQr,
    CUSTOM_FLOW,
    flowName,
    flowTitle,
    CommissioningRefusals,
    isCommissioningGiveUp,
    manualPairingCode,
    manualPairingCodeDigits,
    ON_NETWORK_ONLY,
    qrPayloadFields,
    qrPayloadWith,
    qrPayloadWithPrefix,
    recordDiscoveredTh,
    recordDiscoveryCapabilityAbsent,
    ABSENT_DEVICE_GIVE_UP,
    recordDiscriminatorHonored,
    recordBackInCommissioningMode,
    recordGeneratedManualCode,
    recordManualParse,
    recordParse,
    recordGeneratedPayload,
    recordNotCommissioned,
    recordNotCommissionable,
    recordUserIntentCommissioningStart,
    recordUnpair,
    thCodeParts,
    thCommissionableInstanceNames,
    recordVendorOutcome,
    STANDARD_FLOW,
    thElevenDigitCodeParts,
    thPrintedManualCode,
    USER_INTENT_FLOW,
} from "../cert/tc-dd-support.js";
import type { RecordedCheck } from "../cert/tc-support.js";
import { CertCheckFailedError, CertCleanupError, CommissionedRefs, record, withChecks } from "../cert/tc-support.js";
import { fakeCertNode } from "./fake-cert-node.js";

/**
 * `devicediscovery.adoc`'s own example payload for TC-DD-3.14: vendor id 0xFFF1, product id 0x8001,
 * custom commissioning flow, OnNetwork discovery, discriminator 0xF00, passcode 20202021.
 */
const PLAN_PAYLOAD = "MT:-24J029Q00KA0648G00";

/** The payloads the plan itself expects for each substitution, keyed by what it substituted. */
const PLAN_INVALID_PASSCODE_PAYLOADS: [passcode: number, payload: string][] = [
    [0, "MT:-24J029Q00OC0000000"],
    [11111111, "MT:-24J029Q00KMSP0Z800"],
    [22222222, "MT:-24J029Q00GWID1WH00"],
    [33333333, "MT:-24J029Q00C4912TQ00"],
    [44444444, "MT:-24J029Q008E.Q2QZ00"],
    [55555555, "MT:-24J029Q004ORE3N610"],
    [66666666, "MT:-24J029Q000YH24KF10"],
    [77777777, "MT:-24J029Q00Y58S4HO10"],
    [88888888, "MT:-24J029Q00UF-F5EX10"],
    [99999999, "MT:-24J029Q00QPQ36B420"],
    [12345678, "MT:-24J029Q004QG46Y900"],
    [87654321, "MT:-24J029Q00YX018EW10"],
];

describe("flow naming", () => {
    it("titles each flow the plan defines", () => {
        expect([STANDARD_FLOW, USER_INTENT_FLOW, CUSTOM_FLOW].map(flowTitle)).deep.equal([
            "Standard",
            "User-Intent",
            "Custom",
        ]);
    });

    it("refuses to title a flow the specification does not define", () => {
        // The field is two bits wide, so a test case could name 3 and there is nothing to call it
        expect(() => flowTitle(3)).throw(InternalError);
    });

    it("names an undefined flow by its value, because a verdict has to say which one it saw", () => {
        expect(flowName(3)).equal("flow 3");
        expect(flowName(USER_INTENT_FLOW)).equal("the user-intent flow");
    });
});

describe("qrPayloadWith", () => {
    it("substitutes the version the plan's own example payload does", () => {
        expect(qrPayloadWith(PLAN_PAYLOAD, { version: 0b010 })).equal("MT:034J029Q00KA0648G00");
    });

    it("substitutes each forbidden passcode the plan's own example payloads do", () => {
        for (const [passcode, expected] of PLAN_INVALID_PASSCODE_PAYLOADS) {
            expect(qrPayloadWith(PLAN_PAYLOAD, { passcode })).equal(expected, `passcode ${passcode}`);
        }
    });

    it("substitutes the discovery capabilities, which is what makes a BLE-only TH testable", () => {
        // chip-all-clusters-app's own payload, whose bitmask is BLE alone
        expect(qrPayloadWith("MT:-24J042C00KA0648G00", { discoveryCapabilities: ON_NETWORK_ONLY })).equal(
            "MT:-24J0AFN00KA0648G00",
        );
    });

    it("substitutes the flow, which is the field TC-DD-3.12 and TC-DD-3.13 are named for", () => {
        // The plan's own example payload carries the custom flow, and the standard-flow form of it is
        // the payload the capabilities test above arrives at from the other direction
        expect(qrPayloadWith(PLAN_PAYLOAD, { flowType: STANDARD_FLOW })).equal("MT:-24J0AFN00KA0648G00");
        expect(qrPayloadWith(PLAN_PAYLOAD, { flowType: USER_INTENT_FLOW })).equal("MT:-24J06VO00KA0648G00");
        expect(qrPayloadWith("MT:-24J0AFN00KA0648G00", { flowType: CUSTOM_FLOW })).equal(PLAN_PAYLOAD);
    });

    it("leaves every other field where it was", () => {
        expect(qrPayloadWith(PLAN_PAYLOAD, {})).equal(PLAN_PAYLOAD);
    });

    it("carries appended TLV data through", () => {
        // The plan payload with § 5.1.5's own example TLV: serial number "1234567890" under tag 0x00
        const withTlv = "MT:-24J029Q00KA064IJ3P0IXZB0DK5N1K8SQ1RYCU1-A40";

        expect(qrPayloadWith(withTlv, { passcode: 12345678 })).equal("MT:-24J029Q004QG466D3P0IXZB0DK5N1K8SQ1RYCU1-A40");
    });

    it("refuses a code that is not a QR onboarding payload", () => {
        expect(() => qrPayloadWith("34970112336552132769", { version: 2 })).throw(InternalError);
    });

    it("substitutes the discriminator, which is what names a device nothing advertises", () => {
        expect(qrPayloadWith(PLAN_PAYLOAD, { discriminator: 255 })).equal("MT:-24J0KI827R-.548G00");
        expect(qrPayloadWith(PLAN_PAYLOAD, { discriminator: 0 })).equal("MT:-24J029Q00YZ.548G00");
    });

    it("refuses a discriminator too wide for the twelve bits the field holds", () => {
        expect(() => qrPayloadWith(PLAN_PAYLOAD, { discriminator: 0x1000 })).throw(InternalError);
    });

    it("refuses a flow too wide for the two bits the field holds", () => {
        expect(() => qrPayloadWith(PLAN_PAYLOAD, { flowType: 4 })).throw(InternalError);
    });

    it("refuses a value too wide for the field it substitutes", () => {
        expect(() => qrPayloadWith(PLAN_PAYLOAD, { version: 0b1000 })).throw(InternalError);
        expect(() => qrPayloadWith(PLAN_PAYLOAD, { passcode: 2 ** 27 })).throw(InternalError);
    });

    it("refuses a value the bitwise operators would coerce", () => {
        expect(() => qrPayloadWith(PLAN_PAYLOAD, { version: 1.5 })).throw(InternalError);
        expect(() => qrPayloadWith(PLAN_PAYLOAD, { passcode: NaN })).throw(InternalError);
        expect(() => qrPayloadWith(PLAN_PAYLOAD, { version: -1 })).throw(InternalError);
    });
});

describe("qrPayloadWithPrefix", () => {
    it("substitutes the prefix the plan's own example payload does", () => {
        expect(qrPayloadWithPrefix(PLAN_PAYLOAD, "AB:")).equal("AB:-24J029Q00KA0648G00");
    });

    it("refuses a code that is not a QR onboarding payload", () => {
        expect(() => qrPayloadWithPrefix("34970112336552132769", "AB:")).throw(InternalError);
    });
});

/** What each context recorded, for a test judging the evidence rather than only the outcome. */
const recordedChecks = new WeakMap<CertStepContext, CheckRecord[]>();

function checksOf(cx: CertStepContext): CheckRecord[] {
    return recordedChecks.get(cx) ?? [];
}

/** A step context whose DUT controller answers commissioning as the test says, and nothing else. */
function contextWith(
    commission: () => Promise<CertNodeRef>,
    decommission: (ref: CertNodeRef) => Promise<void> = async () => {},
): CertStepContext {
    const unused = () => Promise.reject(new InternalError("not used by these tests"));
    const noLines = async function* (): AsyncGenerator<string> {};

    const nodeFor = (ref: CertNodeRef) => fakeCertNode({ decommission: () => decommission(ref) });

    const dut = {
        id: "dut",
        log: new LogFollower(noLines(), "dut"),
        async start() {},
        async close() {},
        commission,
        parseQrPayload: unused,
        parseManualPairingCode: unused,
        node: nodeFor,
        group: (): never => {
            throw new InternalError("not used by these tests");
        },
    } satisfies ControllerAdapter;

    const checks = new Array<CheckRecord>();
    const cx: CertStepContext = {
        controllers: { dut },
        devices: {},
        controllerSelection: resolveControllerSelection(),
        deviceFlavor: undefined,
        picsMet: () => {
            throw new InternalError("not used by these tests");
        },
        recorder: {
            beginStep() {},
            check(record) {
                checks.push(record);
            },
            endStep() {
                return [];
            },
            async flush() {
                return "";
            },
        },
    };
    recordedChecks.set(cx, checks);

    return cx;
}

describe("CommissioningRefusals", () => {
    const BUDGETS = { refusalTimeout: Millis(100), settleTimeout: Millis(100) };

    it("does not accept a bare UnexpectedDataError, which commissioning raises after taking the payload", async () => {
        const cx = contextWith(() => Promise.reject(new UnexpectedDataError("Invalid response from device")));
        const refusals = new CommissioningRefusals(BUDGETS);

        await expect(refusals.requireRefusal(cx, { qrPairingCode: "MT:whatever" }, "must be refused")).rejectedWith(
            CertCheckFailedError,
            /unrelated reason/,
        );
    });

    it("fails on a rejection that says nothing about the payload", async () => {
        const cx = contextWith(() => Promise.reject(new InternalError("chip-tool produced no reply")));
        const refusals = new CommissioningRefusals(BUDGETS);

        await expect(refusals.requireRefusal(cx, { qrPairingCode: "MT:whatever" }, "must be refused")).rejectedWith(
            CertCheckFailedError,
            /unrelated reason/,
        );
    });

    it("does not accept chip-tool failing after it took the payload", async () => {
        const cx = contextWith(() => Promise.reject(new ChipToolCommandError("chip-tool commissioning failed")));
        const refusals = new CommissioningRefusals(BUDGETS);

        await expect(refusals.requireRefusal(cx, { qrPairingCode: "MT:whatever" }, "must be refused")).rejectedWith(
            CertCheckFailedError,
            /unrelated reason/,
        );
    });

    it("accepts a controller that marked the payload itself as refused", async () => {
        const cx = contextWith(() =>
            Promise.reject(new OnboardingPayloadRefusedError("chip-tool refused the payload")),
        );
        const refusals = new CommissioningRefusals(BUDGETS);

        await refusals.requireRefusal(cx, { qrPairingCode: "MT:whatever" }, "must be refused");
        await refusals.settle(cx);
    });

    const advertising = async () => {};

    function giveUp(cx: CertStepContext, refusals: CommissioningRefusals, probe = advertising) {
        return refusals.requireGiveUp(cx, { manualPairingCode: "749" }, "DUT gave up", Millis(100), {
            probeCommissionable: probe,
        });
    }

    it("does not accept a payload refusal as proof that no device was there", async () => {
        // Otherwise a malformed generated code passes the step at ~1ms, having never reached discovery
        const cx = contextWith(() => Promise.reject(new OnboardingPayloadRefusedError("bad code")));
        const refusals = new CommissioningRefusals(BUDGETS);

        await expect(giveUp(cx, refusals)).rejectedWith(CertCheckFailedError, /unrelated reason/);
    });

    it("accepts a give-up on a well-formed code naming a device that is not there", async () => {
        const cx = contextWith(() =>
            Promise.reject(new DeviceNotDiscoveredError("No commissionable device was discovered")),
        );
        const refusals = new CommissioningRefusals(BUDGETS);

        await giveUp(cx, refusals);
        await refusals.settle(cx);

        expect(checksOf(cx).at(-1)?.detail).match(
            /^commissioning from 749 rejected after .*No commissionable device was discovered$/,
        );
    });

    it("does not accept a failure that is not a give-up", async () => {
        const cx = contextWith(() => Promise.reject(new InternalError("controller would not start")));
        const refusals = new CommissioningRefusals(BUDGETS);

        await expect(giveUp(cx, refusals)).rejectedWith(CertCheckFailedError, /unrelated reason/);
    });

    it("does not accept a matterjs-server error reply that names no give-up", async () => {
        const cx = contextWith(() => Promise.reject(new MatterServerCommandError("commission_with_code", 1, "failed")));
        const refusals = new CommissioningRefusals(BUDGETS);

        await expect(giveUp(cx, refusals)).rejectedWith(CertCheckFailedError, /unrelated reason/);
    });

    it("makes no attempt when the TH is not observed advertising", async () => {
        let attempts = 0;
        const cx = contextWith(() => {
            attempts++;
            return Promise.reject(new DeviceNotDiscoveredError("No commissionable device was discovered"));
        });
        const refusals = new CommissioningRefusals(BUDGETS);
        const notAdvertising = async () => {
            throw new CertCheckFailedError("TH is not advertising as commissionable");
        };

        await expect(giveUp(cx, refusals, notAdvertising)).rejectedWith(CertCheckFailedError, /not advertising/);
        expect(attempts).equal(0);
    });

    it("tries every code before failing on the one the DUT did not refuse", async () => {
        const offered = new Array<string>();
        const cx = contextWith(() => {
            offered.push(String(offered.length));
            return offered.length === 2
                ? Promise.reject(new ChipToolCommandError("chip-tool commissioning failed"))
                : Promise.reject(new OnboardingPayloadRefusedError("bad code"));
        });
        const refusals = new CommissioningRefusals(BUDGETS);
        const attempts = ["1", "2", "3"].map(code => ({ target: { manualPairingCode: code }, what: `code ${code}` }));

        await expect(refusals.requireEachRefused(cx, attempts)).rejectedWith(CertCheckFailedError, /1 of 3 codes/);
        expect(offered).length(3);
        expect(checksOf(cx).map(check => check.verdict)).deep.equal(["pass", "fail", "pass"]);
    });

    it("fails when something was commissioned after all", async () => {
        const removed = new Array<CertNodeRef>();
        const cx = contextWith(
            () => Promise.resolve("unexpected-ref"),
            async ref => {
                removed.push(ref);
            },
        );
        const refusals = new CommissioningRefusals(BUDGETS);

        await expect(giveUp(cx, refusals)).rejectedWith(CertCheckFailedError);

        await refusals.settle(cx);
        expect(removed).deep.equal(["unexpected-ref"]);
    });

    it("removes the fabric of a commissioning that succeeded after its own budget expired", async () => {
        let finish: (ref: CertNodeRef) => void = () => {};
        const removed = new Array<CertNodeRef>();
        const cx = contextWith(
            () => new Promise<CertNodeRef>(resolve => (finish = resolve)),
            async ref => {
                removed.push(ref);
            },
        );
        const refusals = new CommissioningRefusals(BUDGETS);

        await expect(refusals.requireRefusal(cx, { qrPairingCode: "MT:whatever" }, "must be refused")).rejectedWith(
            CertCheckFailedError,
        );

        // On a macrotask, so a settle() that did not actually wait returns with nothing to remove
        const settling = refusals.settle(cx);
        setTimeout(() => finish("late-ref"), 20);
        await settling;

        expect(removed).deep.equal(["late-ref"]);
    });

    it("reports a stray fabric it could not remove", async () => {
        const cx = contextWith(
            () => Promise.resolve("stray-ref"),
            async () => {
                throw new InternalError("node is unreachable");
            },
        );
        const refusals = new CommissioningRefusals(BUDGETS);

        await expect(refusals.requireRefusal(cx, { qrPairingCode: "MT:whatever" }, "must be refused")).rejectedWith(
            CertCheckFailedError,
        );

        await expect(refusals.settle(cx)).rejectedWith(CertCleanupError, /stray-ref: node is unreachable/);
    });

    it("removes a fabric with the controller that made the attempt", async () => {
        const removedByDut = new Array<CertNodeRef>();
        const cx = contextWith(
            () => Promise.reject(new InternalError("not used by this test")),
            async ref => {
                removedByDut.push(ref);
            },
        );
        const removedByHelper = new Array<CertNodeRef>();
        cx.controllers.th_cr3 = {
            ...cx.controllers.dut,
            id: "th_cr3",
            node: ref =>
                fakeCertNode({
                    decommission: async () => {
                        removedByHelper.push(ref);
                    },
                }),
        };
        const refusals = new CommissioningRefusals<"th_cr3">(BUDGETS);

        refusals.track(Promise.resolve("helper-ref"), "th_cr3");
        await refusals.settle(cx);

        expect(removedByHelper).deep.equal(["helper-ref"]);
        expect(removedByDut).deep.equal([]);
    });

    it("gives up on an attempt that never settles rather than holding the run open", async () => {
        const cx = contextWith(() => new Promise<CertNodeRef>(() => {}));
        const refusals = new CommissioningRefusals(BUDGETS);

        await expect(refusals.requireRefusal(cx, { qrPairingCode: "MT:whatever" }, "must be refused")).rejected;

        await expect(refusals.settle(cx)).rejectedWith(CertCleanupError, /still running/);
    });
});

/** A TH whose own setup code is the one `payload` carries. */
function thOf(payload: string, logLines = new Array<string>(), flavor: DeviceFlavor = "matterjs"): CertDevice {
    const { discriminator, passcode } = qrPayloadFields(payload);
    const log = new LineQueue();
    for (const line of logLines) {
        log.push(line);
    }
    return {
        id: "th",
        app: "all-clusters",
        commissioning: { kind: "on-network", passcode, discriminator, qrPairingCode: payload },
        pics: new PicsFile([]),
        async initialize() {},
        async start() {},
        async stop() {},
        async close() {},
        async snapshot() {
            return {};
        },
        async restore() {},
        backchannel: async () => {},
        flavor,
        log: new LogFollower(log.follow(), "th"),
        exit: new Promise<DeviceExitInfo>(() => {}),
    };
}

/** matter.js's publish line for a commissionable instance. */
function matterjsPublished(instanceName: string) {
    return `INFO MdnsAdvertisement Publishing kind: commissionable service: mdns:${instanceName}._matterc._udp.local`;
}

describe("thCommissionableInstanceNames", () => {
    const PAYLOAD = "MT:-24J042C00KA0648G00";
    const CHIP_DECIDED = "[1793233453.130] [5634:5634] [DIS] Updating services using commissioning mode 1";

    it("reads every instance a matter.js TH published", async () => {
        const th = thOf(PAYLOAD, [matterjsPublished("1111111111111111"), matterjsPublished("2222222222222222")]);

        expect(await thCommissionableInstanceNames(th)).deep.equal(["1111111111111111", "2222222222222222"]);
    });

    it("ignores the harness's own annotations, which may quote another TH's publish line", async () => {
        const th = thOf(PAYLOAD, [matterjsPublished("1111111111111111")]);
        await th.log.settled();
        th.log.annotate(`pass: matched=${matterjsPublished("2222222222222222")}`);

        expect(await thCommissionableInstanceNames(th)).deep.equal(["1111111111111111"]);
    });

    it("reads only the instances published from the given line on", async () => {
        const th = thOf(PAYLOAD, [matterjsPublished("1111111111111111"), matterjsPublished("2222222222222222")]);

        expect(await thCommissionableInstanceNames(th, 1)).deep.equal(["2222222222222222"]);
    });

    it("reads the instance chip's minimal mDNS lists", async () => {
        const th = thOf(
            PAYLOAD,
            [CHIP_DECIDED, "[1793233453.135] [5634:5634] [DIS] Responding with 5263DE7B38DC48B4._matterc._udp.local"],
            "chip-local",
        );

        expect(await thCommissionableInstanceNames(th)).deep.equal(["5263DE7B38DC48B4"]);
    });

    it("reads the instance a chip platform build publishes", async () => {
        const th = thOf(
            PAYLOAD,
            [CHIP_DECIDED, "[DIS] mDNS service published: _matterc._udp; instance name: 5263DE7B38DC48B4"],
            "chip-local",
        );

        expect(await thCommissionableInstanceNames(th)).deep.equal(["5263DE7B38DC48B4"]);
    });

    it("waits for the instance chip lists after deciding to advertise", async () => {
        const log = new LineQueue();
        const th = { ...thOf(PAYLOAD, [], "chip-local"), log: new LogFollower(log.follow(), "th") };
        log.push(CHIP_DECIDED);

        const names = thCommissionableInstanceNames(th);
        setTimeout(() => log.push("[DIS] Responding with 5263DE7B38DC48B4._matterc._udp.local"), 20);

        expect(await names).deep.equal(["5263DE7B38DC48B4"]);
    });

    it("names none when the TH decided without naming an instance", async () => {
        const th = thOf(PAYLOAD, [CHIP_DECIDED], "chip-local");

        expect(await thCommissionableInstanceNames(th)).deep.equal([]);
    });
});

describe("recordDiscoveredTh", () => {
    // chip-all-clusters-app's own payload: discriminator 3840, vendor 0xFFF1, product 0x8001
    const TH_PAYLOAD = "MT:-24J042C00KA0648G00";
    const TH_NODE: DiscoveredCommissionableNode = {
        instanceName: "5E6B9D0C1A2F3B4C",
        longDiscriminator: 3840,
        vendorId: 0xfff1,
        productId: 0x8001,
        commissioningMode: 1,
    };

    function contextDiscovering(discover: ControllerAdapter["discoverCommissionableNodes"]) {
        const cx = contextWith(() => Promise.reject(new InternalError("not used by these tests")));
        cx.controllers.dut.discoverCommissionableNodes = discover;
        return cx;
    }

    it("passes when one reported node carries the TH's discriminator, vendor and product", async () => {
        const filters = new Array<unknown>();
        const other = { ...TH_NODE, instanceName: "OTHER", longDiscriminator: 1234 };
        const cx = contextDiscovering(async filter => {
            filters.push(filter);
            return [other, TH_NODE];
        });

        await recordDiscoveredTh(cx, thOf(TH_PAYLOAD, [matterjsPublished(TH_NODE.instanceName)]));

        expect(filters).deep.equal([{ longDiscriminator: 3840 }]);
        const [check] = checksOf(cx);
        expect(check.verdict).equal("pass");
        expect(check.detail).contains("5E6B9D0C1A2F3B4C (D=3840 vendorId=65521 productId=32769 CM=1)");
    });

    it("searches for the discriminator of the TH's payload, not of its configuration", async () => {
        const filters = new Array<unknown>();
        const cx = contextDiscovering(async filter => {
            filters.push(filter);
            return [TH_NODE];
        });
        const th = thOf(TH_PAYLOAD, [matterjsPublished(TH_NODE.instanceName)]);
        th.commissioning = { ...th.commissioning, discriminator: 1234 };

        await recordDiscoveredTh(cx, th);

        expect(filters).deep.equal([{ longDiscriminator: 3840 }]);
        expect(checksOf(cx)[0].verdict).equal("pass");
    });

    for (const [what, reported] of [
        ["another instance", { instanceName: "OTHER" }],
        ["another discriminator", { longDiscriminator: 3841 }],
        ["another vendor", { vendorId: 0xfff2 }],
        ["another product", { productId: 0x8002 }],
        ["no vendor and product", { vendorId: undefined, productId: undefined }],
    ] as const) {
        it(`fails when the DUT reports the TH with ${what}`, async () => {
            const cx = contextDiscovering(async () => [{ ...TH_NODE, ...reported }]);

            await expect(
                recordDiscoveredTh(cx, thOf(TH_PAYLOAD, [matterjsPublished(TH_NODE.instanceName)])),
            ).rejectedWith(CertCheckFailedError);
            expect(checksOf(cx).map(({ verdict }) => verdict)).deep.equal(["fail"]);
        });
    }

    it("fails, naming it, when the DUT reports no node", async () => {
        const cx = contextDiscovering(async () => []);

        await expect(recordDiscoveredTh(cx, thOf(TH_PAYLOAD, [matterjsPublished(TH_NODE.instanceName)]))).rejectedWith(
            CertCheckFailedError,
        );
        expect(checksOf(cx)[0]?.detail).contains("DUT reported no commissionable node");
    });

    it("records a failed discovery as the DUT's failure", async () => {
        const failure = new ChipToolCommandError("chip-tool discovery failed");
        const cx = contextDiscovering(async () => {
            throw failure;
        });

        await expect(recordDiscoveredTh(cx, thOf(TH_PAYLOAD, [matterjsPublished(TH_NODE.instanceName)]))).rejectedWith(
            failure,
        );
        expect(checksOf(cx).map(({ verdict }) => verdict)).deep.equal(["fail"]);
    });

    it("hands a controller refusal on without recording it as the DUT's failure", async () => {
        const refusal = new UnsupportedByControllerError(
            "discoverCommissionableNodes",
            "test",
            "not offered",
            "commissionable-discovery",
        );
        const cx = contextDiscovering(async () => {
            throw refusal;
        });

        await expect(recordDiscoveredTh(cx, thOf(TH_PAYLOAD, [matterjsPublished(TH_NODE.instanceName)]))).rejectedWith(
            refusal,
        );
        expect(checksOf(cx)).deep.equal([]);
    });

    it("hands a controller without the capability on as a missing declaration, recording nothing", async () => {
        const cx = contextDiscovering(undefined);

        await expect(recordDiscoveredTh(cx, thOf(TH_PAYLOAD, [matterjsPublished(TH_NODE.instanceName)]))).rejectedWith(
            UnsupportedByControllerError,
        );
        expect(checksOf(cx)).deep.equal([]);
    });
});

describe("recordParse", () => {
    function contextWithParser(): CertStepContext {
        const cx = contextWith(() => Promise.reject(new InternalError("not used by these tests")));
        cx.controllers.dut.parseQrPayload = async payload => {
            const { version, vendorId, productId, flowType, discoveryCapabilities, discriminator, passcode } =
                qrPayloadFields(payload);
            return { version, vendorId, productId, flowType, discoveryCapabilities, discriminator, passcode };
        };
        return cx;
    }

    // chip-all-clusters-app's own payload: standard flow, BLE alone
    const BLE_PAYLOAD = "MT:-24J042C00KA0648G00";

    it("hands a controller refusal on without recording it as the DUT failing to parse", async () => {
        const cx = contextWithParser();
        const refusal = new UnsupportedByControllerError(
            "parseQrPayload",
            "test",
            "not offered",
            "onboarding-payload-parse",
        );
        cx.controllers.dut.parseQrPayload = async () => {
            throw refusal;
        };

        await expect(recordParse(cx, BLE_PAYLOAD, { th: thOf(BLE_PAYLOAD) })).rejectedWith(refusal);
        expect(checksOf(cx)).deep.equal([]);
    });

    it("passes for a standard-flow payload offering the capability asked for", async () => {
        const cx = contextWithParser();

        await recordParse(cx, BLE_PAYLOAD, { th: thOf(BLE_PAYLOAD), offering: { capability: "ble" } });

        expect(checksOf(cx).map(({ verdict }) => verdict)).deep.equal(["pass", "pass"]);
    });

    it("fails when the payload offers a capability other than the one asked for", async () => {
        const cx = contextWithParser();
        const payload = qrPayloadWith(BLE_PAYLOAD, { discoveryCapabilities: ON_NETWORK_ONLY });

        await expect(recordParse(cx, payload, { th: thOf(payload), offering: { capability: "ble" } })).rejectedWith(
            CertCheckFailedError,
            /does not offer ble/,
        );
    });

    it("records the offering even when the setup code is not the TH's", async () => {
        const cx = contextWithParser();
        const otherTh = thOf(qrPayloadWith(BLE_PAYLOAD, { discriminator: 1234 }));

        await expect(recordParse(cx, BLE_PAYLOAD, { th: otherTh, offering: { capability: "ble" } })).rejectedWith(
            CertCheckFailedError,
            /1 of 2 checks failed/,
        );
        expect(checksOf(cx).map(({ verdict }) => verdict)).deep.equal(["fail", "pass"]);
        expect(checksOf(cx)[1]?.detail).contains("offering discovery over ble");
    });

    // The flow a test case is named for is the caller's, not a constant: TC-DD-3.13 writes a flow no
    // subject publishes, and a helper hardcoding the standard one would have printed a verdict naming
    // a flow nobody checked
    it("judges the payload against the flow the caller asked for", async () => {
        const cx = contextWithParser();

        await recordParse(cx, PLAN_PAYLOAD, {
            th: thOf(PLAN_PAYLOAD),
            offering: { capability: "onIpNetwork", flowType: CUSTOM_FLOW },
        });

        const check = checksOf(cx).at(-1);
        expect(check?.verdict).equal("pass");
        expect(check?.detail).contains("flowType=2");
    });

    it("fails when the payload carries a different flow from the one asked for", async () => {
        const cx = contextWithParser();

        await expect(
            recordParse(cx, PLAN_PAYLOAD, {
                th: thOf(PLAN_PAYLOAD),
                offering: { capability: "onIpNetwork", flowType: USER_INTENT_FLOW },
            }),
        ).rejectedWith(CertCheckFailedError, /flowType 2 rather than the user-intent flow/);
    });

    it("fails when the payload names a commissioning flow other than the standard one", async () => {
        const cx = contextWithParser();

        // The plan's own example payload, which carries the custom flow
        await expect(
            recordParse(cx, PLAN_PAYLOAD, { th: thOf(PLAN_PAYLOAD), offering: { capability: "onIpNetwork" } }),
        ).rejectedWith(CertCheckFailedError, /flowType 2 rather than the standard flow/);
    });
});

describe("recordDiscoveryCapabilityAbsent", () => {
    /** A DUT that reads a payload the way both real controllers do. */
    function contextWithParser(): CertStepContext {
        const cx = contextWith(() => Promise.reject(new InternalError("not used by these tests")));
        cx.controllers.dut.parseQrPayload = async payload => {
            const { version, vendorId, productId, flowType, discoveryCapabilities, discriminator, passcode } =
                qrPayloadFields(payload);
            return { version, vendorId, productId, flowType, discoveryCapabilities, discriminator, passcode };
        };
        return cx;
    }

    // chip-all-clusters-app's own payload, whose bitmask is BLE alone — the plan's own example payload
    // is already OnNetwork-only, so substituting the capabilities into it changes nothing and the check
    // would hold however the field were compared
    const BLE_PAYLOAD = "MT:-24J042C00KA0648G00";

    it("passes for a payload that changed nothing but the capabilities", async () => {
        const cx = contextWithParser();

        await recordDiscoveryCapabilityAbsent(
            cx,
            qrPayloadWith(BLE_PAYLOAD, { discoveryCapabilities: ON_NETWORK_ONLY }),
            "ble",
            "no BLE",
            BLE_PAYLOAD,
        );

        expect(checksOf(cx).map(({ verdict }) => verdict)).deep.equal(["pass", "pass"]);
    });

    it("fails when the derivation moved a field the plan told it to keep", async () => {
        const cx = contextWithParser();

        await expect(
            recordDiscoveryCapabilityAbsent(
                cx,
                qrPayloadWith(BLE_PAYLOAD, { discoveryCapabilities: ON_NETWORK_ONLY, passcode: 12345678 }),
                "ble",
                "no BLE",
                BLE_PAYLOAD,
            ),
        ).rejectedWith(CertCheckFailedError, /passcode=20202021/);
    });

    it("fails when the payload still offers the capability", async () => {
        const cx = contextWithParser();

        await expect(recordDiscoveryCapabilityAbsent(cx, BLE_PAYLOAD, "ble", "no BLE", BLE_PAYLOAD)).rejectedWith(
            CertCheckFailedError,
            /ble is offered/,
        );
    });
});

describe("recordVendorOutcome", () => {
    const CODE = "34970112332";
    const IDS = { vendorId: 0xfff2, thVendorId: 0xfff1 };
    const BUDGET = { refusalTimeout: Millis(50), settleTimeout: Millis(50) };

    /** The advertisement check the real helper makes, which these tests have no mDNS to answer. */
    const observed = async () => {};

    it("fails, and leaves cleanup owning the attempt, when the DUT neither onboards nor gives up", async () => {
        const refusals = new CommissioningRefusals(BUDGET);
        const cx = contextWith(() => new Promise<CertNodeRef>(() => {}));

        await expect(
            recordVendorOutcome(
                cx,
                CODE,
                new CommissionedRefs(),
                refusals,
                "vendor outcome",
                Millis(50),
                IDS,
                observed,
            ),
        ).rejectedWith(/neither onboarded the TH nor gave up/);

        await expect(refusals.settle(cx)).rejectedWith(/still running/);
    });

    it("records the DUT onboarding the TH, leaving the fabric to the step that owns it", async () => {
        const refusals = new CommissioningRefusals(BUDGET);
        const decommissioned = new Array<CertNodeRef>();
        const cx = contextWith(
            async () => "peer1" as CertNodeRef,
            async ref => {
                decommissioned.push(ref);
            },
        );
        const commissioned = new CommissionedRefs();

        await recordVendorOutcome(cx, CODE, commissioned, refusals, "vendor outcome", Millis(50), IDS, observed);

        expect(commissioned.get("dut")).equal("peer1");

        // Cleanup must not remove it as well: the ref above is what removes it, and a second removal
        // of the same fabric fails
        await refusals.settle(cx);
        expect(decommissioned).deep.equal([]);
    });

    it("records the DUT giving up on the code, and which vendor id the code named", async () => {
        const refusals = new CommissioningRefusals(BUDGET);
        const cx = contextWith(async () => {
            throw new DeviceNotDiscoveredError("No commissionable device was discovered");
        });
        const commissioned = new CommissionedRefs();

        await recordVendorOutcome(cx, CODE, commissioned, refusals, "vendor outcome", Millis(50), IDS, observed);

        expect(commissioned.get("dut")).equal(undefined);
        const detail = checksOf(cx).at(-1)?.detail ?? "";
        expect(detail).contains("DUT terminated commissioning");
        expect(detail).contains("the code names vendor 0xfff2 where the TH's own payload names 0xfff1");
        await refusals.settle(cx);
    });

    it("accepts a give-up that tried a candidate and failed on it", async () => {
        const refusals = new CommissioningRefusals(BUDGET);
        const cx = contextWith(async () => {
            throw new DiscoveryAggregateError(
                [new UnexpectedDataError("PASE failed for a candidate that matched the short discriminator")],
                "discovery of node with discriminator 15 failed",
            );
        });

        await recordVendorOutcome(
            cx,
            CODE,
            new CommissionedRefs(),
            refusals,
            "vendor outcome",
            Millis(50),
            IDS,
            observed,
        );

        expect(checksOf(cx).at(-1)?.detail).contains("DUT terminated commissioning");
        await refusals.settle(cx);
    });

    it("does not accept a rejection that says nothing about the code", async () => {
        const refusals = new CommissioningRefusals(BUDGET);
        const cx = contextWith(async () => {
            throw new InternalError("the controller would not start");
        });

        await expect(
            recordVendorOutcome(
                cx,
                CODE,
                new CommissionedRefs(),
                refusals,
                "vendor outcome",
                Millis(50),
                IDS,
                observed,
            ),
        ).rejectedWith(CertCheckFailedError, /says nothing about the code/);

        await refusals.settle(cx);
    });

    it("does not accept a payload refusal, which happens before the controller looks for the TH", async () => {
        const refusals = new CommissioningRefusals(BUDGET);
        const cx = contextWith(async () => {
            throw new OnboardingPayloadRefusedError(`Refused manual pairing code ${CODE}`);
        });

        await expect(
            recordVendorOutcome(
                cx,
                CODE,
                new CommissionedRefs(),
                refusals,
                "vendor outcome",
                Millis(50),
                IDS,
                observed,
            ),
        ).rejectedWith(CertCheckFailedError, /says nothing about the code/);

        await refusals.settle(cx);
    });

    it("accepts chip-tool's own give-up, which its output cannot qualify", async () => {
        const refusals = new CommissioningRefusals(BUDGET);
        const cx = contextWith(async () => {
            throw new ChipToolCommandError("chip-tool commissioning of node 4113 failed");
        });

        await recordVendorOutcome(
            cx,
            CODE,
            new CommissionedRefs(),
            refusals,
            "vendor outcome",
            Millis(50),
            IDS,
            observed,
        );

        await refusals.settle(cx);
    });

    it("does not drive the attempt when the TH was not observed advertising", async () => {
        const refusals = new CommissioningRefusals(BUDGET);
        let commissionCalled = false;
        const cx = contextWith(async () => {
            commissionCalled = true;
            return "peer1" as CertNodeRef;
        });

        await expect(
            recordVendorOutcome(
                cx,
                CODE,
                new CommissionedRefs(),
                refusals,
                "vendor outcome",
                Millis(50),
                IDS,
                async () => {
                    throw new CertCheckFailedError("TH advertising before the attempt check failed");
                },
            ),
        ).rejectedWith(CertCheckFailedError, /TH advertising before the attempt/);

        expect(commissionCalled).equal(false);
        await refusals.settle(cx);
    });

    it("says so when the code names the vendor the TH itself advertises", async () => {
        const refusals = new CommissioningRefusals(BUDGET);
        const cx = contextWith(async () => "peer1" as CertNodeRef);

        await recordVendorOutcome(
            cx,
            CODE,
            new CommissionedRefs(),
            refusals,
            "vendor outcome",
            Millis(50),
            { vendorId: 0xfff1, thVendorId: 0xfff1 },
            observed,
        );

        expect(checksOf(cx).at(-1)?.detail).contains("substitutes nothing");
        await refusals.settle(cx);
    });
});

describe("manualPairingCode", () => {
    /** devicediscovery.adoc TC-DD-3.17's own example device: discriminator 0xF00, passcode 20202021. */
    const PLAN_DEVICE = { vidPidPresent: true, discriminator: 0xf00, passcode: 20202021, vendorId: 0xfff1 };
    const PLAN_PRODUCT_ID = 0x8001;

    function planCode(overrides: Partial<ManualPairingCodeParts> = {}) {
        return manualPairingCode({ ...PLAN_DEVICE, productId: PLAN_PRODUCT_ID, ...overrides });
    }

    it("writes the plan's own example code", () => {
        expect(planCode()).equal("749701123365521327694");
    });

    it("writes the plan's own substituted codes", () => {
        expect(planCode({ futureFormat: true }), "version").equal("849701123365521327693");
        expect(planCode({ vidPidPresent: false }), "VID_PID_PRESENT").equal("349701123365521327696");
        expect(planCode({ discriminator: 0xe00 }), "short discriminator").equal("733317123365521327692");
        expect(planCode({ productId: 0 }), "product id").equal("749701123365521000006");
        expect(planCode({ checkDigit: 3 }), "check digit").equal("749701123365521327693");
    });

    it("writes the plan's own code for each forbidden passcode", () => {
        const expected: [passcode: number, code: string][] = [
            [0, "749152000065521327698"],
            [11111111, "751911067865521327698"],
            [22222222, "754670135665521327694"],
            [33333333, "757429203465521327699"],
            [44444444, "760188271265521327697"],
            [55555555, "762947339065521327695"],
            [66666666, "749322406965521327695"],
            [77777777, "752081474765521327697"],
            [88888888, "754840542565521327693"],
            [99999999, "757599610365521327695"],
            [12345678, "757678075365521327695"],
            [87654321, "765457534965521327696"],
        ];

        for (const [passcode, code] of expected) {
            expect(planCode({ passcode }), `passcode ${passcode}`).equal(code);
        }
    });

    it("writes the plan's own code for each test vendor id", () => {
        expect(planCode({ vendorId: 0xfff2 })).equal("749701123365522327692");
        expect(planCode({ vendorId: 0xfff3 })).equal("749701123365523327697");
        expect(planCode({ vendorId: 0xfff4 })).equal("749701123365524327693");
    });

    it("writes an 11-digit code when neither id is given", () => {
        expect(manualPairingCode({ vidPidPresent: false, discriminator: 0xf00, passcode: 20202021 })).length(11);
    });

    describe("11-digit form", () => {
        /** devicediscovery.adoc TC-DD-3.16's own example device. */
        const PLAN_SHORT_DEVICE = { vidPidPresent: false, discriminator: 0xf00, passcode: 20202021 };

        function shortCode(overrides: Partial<ManualPairingCodeParts> = {}) {
            return manualPairingCode({ ...PLAN_SHORT_DEVICE, ...overrides });
        }

        it("writes the plan's own example code", () => {
            expect(shortCode()).equal("34970112332");
        });

        it("writes the plan's own substituted codes", () => {
            expect(shortCode({ futureFormat: true }), "version").equal("84970112331");
            expect(shortCode({ vidPidPresent: true }), "VID_PID_PRESENT").equal("74970112334");
            expect(shortCode({ discriminator: 0xe00 }), "short discriminator").equal("33331712336");
            expect(shortCode({ checkDigit: 1 }), "check digit").equal("34970112331");
        });

        it("writes the plan's own code for each forbidden passcode", () => {
            const expected: [passcode: number, code: string][] = [
                [0, "34915200008"],
                [11111111, "35191106788"],
                [22222222, "35467013565"],
                [33333333, "35742920344"],
                [44444444, "36018827124"],
                [55555555, "36294733900"],
                [66666666, "34932240691"],
                [77777777, "35208147474"],
                [88888888, "35484054250"],
                [99999999, "35759961037"],
                [12345678, "35767807533"],
                [87654321, "36545753496"],
            ];

            for (const [passcode, code] of expected) {
                expect(shortCode({ passcode }), `passcode ${passcode}`).equal(code);
            }
        });
    });

    it("refuses a part that does not fit its field", () => {
        expect(() => manualPairingCode({ ...PLAN_DEVICE, productId: 0x10000 }), "productId").throw(InternalError);
        expect(() => manualPairingCode({ ...PLAN_DEVICE, productId: 1, discriminator: 0x1000 }), "disc").throw(
            InternalError,
        );
        expect(() => manualPairingCode({ ...PLAN_DEVICE, productId: 1, checkDigit: 10 }), "checkDigit").throw(
            InternalError,
        );
    });

    it("refuses one id without the other", () => {
        expect(() => manualPairingCode({ ...PLAN_DEVICE, productId: undefined })).throw(InternalError);
    });
});

describe("qrPayloadFields", () => {
    it("reads back the plan's own example payload", () => {
        expect(qrPayloadFields(PLAN_PAYLOAD)).deep.equal({
            prefix: "MT:",
            version: 0,
            vendorId: 0xfff1,
            productId: 0x8001,
            flowType: 2,
            discoveryCapabilities: ON_NETWORK_ONLY,
            discriminator: 0xf00,
            passcode: 20202021,
            tlv: "",
        });
    });

    it("reads back the TLV a payload appends, which no substitution may disturb", () => {
        const withTlv = "MT:-24J029Q00KA064IJ3P0IXZB0DK5N1K8SQ1RYCU1-A40";

        expect(qrPayloadFields(withTlv).tlv).not.equal("");
        expect(qrPayloadFields(withTlv).tlv).equal(qrPayloadFields(qrPayloadWith(withTlv, { passcode: 12345678 })).tlv);
    });

    it("reads back each substitution the plan makes", () => {
        expect(qrPayloadFields("MT:034J029Q00KA0648G00").version, "version").equal(0b010);

        for (const [passcode, payload] of PLAN_INVALID_PASSCODE_PAYLOADS) {
            expect(qrPayloadFields(payload).passcode, `passcode ${passcode}`).equal(passcode);
        }
    });

    it("reads a payload behind a substituted prefix", () => {
        const fields = qrPayloadFields(qrPayloadWithPrefix(PLAN_PAYLOAD, "AB:"));

        expect(fields.prefix).equal("AB:");
        expect(fields.passcode).equal(20202021);
    });

    it("reads back a payload carrying appended TLV data", () => {
        expect(qrPayloadFields("MT:-24J029Q00KA064IJ3P0IXZB0DK5N1K8SQ1RYCU1-A40").passcode).equal(20202021);
    });

    it("refuses a code carrying no prefix at all", () => {
        expect(() => qrPayloadFields("34970112336552132769")).throw(InternalError);
    });
});

describe("manualPairingCodeDigits", () => {
    it("reads back the plan's own example code", () => {
        expect(manualPairingCodeDigits("749701123365521327694")).deep.equal({
            length: 21,
            futureFormat: false,
            vidPidPresent: true,
            shortDiscriminator: 0xf,
            passcode: 20202021,
            vendorId: 0xfff1,
            productId: 0x8001,
            checkDigit: 4,
            checkDigitCorrect: true,
        });
    });

    it("reads back each substitution the plan makes", () => {
        expect(manualPairingCodeDigits("849701123365521327693").futureFormat, "version").equal(true);
        expect(manualPairingCodeDigits("349701123365521327696").vidPidPresent, "VID_PID_PRESENT").equal(false);
        expect(manualPairingCodeDigits("733317123365521327692").shortDiscriminator, "discriminator").equal(0xe);
        expect(manualPairingCodeDigits("749701123365521000006").productId, "product id").equal(0);
        expect(manualPairingCodeDigits("749701123365522327692").vendorId, "vendor id").equal(0xfff2);
        expect(manualPairingCodeDigits("749152000065521327698").passcode, "passcode").equal(0);
    });

    it("reports a check digit that is not the one the digits produce", () => {
        const digits = manualPairingCodeDigits("749701123365521327693");

        expect(digits.checkDigit).equal(3);
        expect(digits.checkDigitCorrect).equal(false);
    });

    it("reads back an 11-digit code", () => {
        const code = manualPairingCode({ vidPidPresent: false, discriminator: 0xf00, passcode: 20202021 });

        expect(manualPairingCodeDigits(code)).deep.contain({
            length: 11,
            vidPidPresent: false,
            shortDiscriminator: 0xf,
            passcode: 20202021,
            vendorId: undefined,
            productId: undefined,
        });
    });

    it("ignores the separators a tester may type", () => {
        expect(manualPairingCodeDigits("7497-011.233 65521327694").passcode).equal(20202021);
    });

    it("refuses a digit count no manual pairing code has", () => {
        expect(() => manualPairingCodeDigits("7497011233655213276")).throw(InternalError);
    });
});

function recordingContext() {
    const checks = new Array<CheckRecord>();
    const cx = contextWith(() => Promise.reject(new InternalError("not used by these tests")));

    return { checks, cx: { ...cx, recorder: { ...cx.recorder, check: (check: CheckRecord) => checks.push(check) } } };
}

describe("recordGeneratedPayload", () => {
    it("records the fields the payload carries", () => {
        const { checks, cx } = recordingContext();

        recordGeneratedPayload(cx, PLAN_PAYLOAD, { passcode: 20202021 }, "plan payload");

        expect(checks).length(1);
        expect(checks[0].verdict).equal("pass");
        expect(checks[0].detail).contain("passcode=20202021");
    });

    it("fails the step when the payload does not carry what the step asked for", () => {
        const { checks, cx } = recordingContext();

        expect(() => recordGeneratedPayload(cx, PLAN_PAYLOAD, { passcode: 12345678 }, "plan payload")).throw(
            CertCheckFailedError,
        );
        expect(checks[0].verdict).equal("fail");
        expect(checks[0].detail).contain("expected passcode=12345678");
    });

    it("fails the step on a prefix the step did not ask for", () => {
        const { cx } = recordingContext();

        expect(() => recordGeneratedPayload(cx, PLAN_PAYLOAD, { prefix: "AB:" }, "plan payload")).throw(
            CertCheckFailedError,
        );
    });
});

describe("recordGeneratedManualCode", () => {
    const PLAN_CODE = "749701123365521327694";

    it("records the digits the code carries", () => {
        const { checks, cx } = recordingContext();

        recordGeneratedManualCode(cx, PLAN_CODE, { vendorId: 0xfff1 }, "plan code");

        expect(checks).length(1);
        expect(checks[0].verdict).equal("pass");
        expect(checks[0].detail).contain("checkDigit=4 (correct)");
    });

    it("fails the step when the code does not carry what the step asked for", () => {
        const { checks, cx } = recordingContext();

        expect(() => recordGeneratedManualCode(cx, PLAN_CODE, { productId: 0 }, "plan code")).throw(
            CertCheckFailedError,
        );
        expect(checks[0].detail).contain("expected productId=0");
    });

    it("asserts the Verhoeff digit no step names, which every step's expected outcome demands", () => {
        const { checks, cx } = recordingContext();

        expect(() => recordGeneratedManualCode(cx, "749701123365521327693", { vendorId: 0xfff1 }, "plan code")).throw(
            CertCheckFailedError,
        );
        expect(checks[0].detail).contain("expected checkDigitCorrect=true");
    });

    it("accepts the wrong check digit the step that asks for one generates", () => {
        const { checks, cx } = recordingContext();

        recordGeneratedManualCode(cx, "749701123365521327693", { checkDigitCorrect: false }, "wrong check digit");

        expect(checks[0].verdict).equal("pass");
        expect(checks[0].detail).contain("not the Verhoeff digit");
    });

    it("fails the step when the code does not differ from the one it must differ from", () => {
        const { checks, cx } = recordingContext();

        expect(() => recordGeneratedManualCode(cx, PLAN_CODE, { differsFrom: PLAN_CODE }, "plan code")).throw(
            CertCheckFailedError,
        );
        expect(checks[0].detail).contain(`expected a code other than ${PLAN_CODE}`);
    });
});

describe("checkGeneratedManualCode", () => {
    const PLAN_CODE = "749701123365521327694";

    it("asserts a field a caller states as undefined rather than silently skipping it", () => {
        // `Partial<T>` accepts an accidental `undefined` from an optional source field, and treating
        // that as "not asserted" is how a step would claim something it never checked
        expect(checkGeneratedManualCode(PLAN_CODE, { productId: undefined }).verdict).equal("fail");
    });

    it("asserts an absent field, which the 11-digit form has", () => {
        const short = manualPairingCode({ vidPidPresent: false, discriminator: 0xf00, passcode: 20202021 });

        expect(checkGeneratedManualCode(short, { vendorId: undefined, productId: undefined }).verdict).equal("pass");
        expect(checkGeneratedManualCode(PLAN_CODE, { vendorId: undefined }).verdict).equal("fail");
    });

    it("asserts a field whose expected value is falsy", () => {
        expect(checkGeneratedManualCode("749701123365521000006", { productId: 0 }).verdict).equal("pass");
        expect(checkGeneratedManualCode(PLAN_CODE, { productId: 0 }).verdict).equal("fail");
        expect(checkGeneratedManualCode("349701123365521327696", { vidPidPresent: false }).verdict).equal("pass");
        expect(checkGeneratedManualCode(PLAN_CODE, { vidPidPresent: false }).verdict).equal("fail");
    });
});

describe("checkGeneratedPayload", () => {
    it("asserts a field a caller states as undefined rather than silently skipping it", () => {
        expect(checkGeneratedPayload(PLAN_PAYLOAD, { passcode: undefined }).verdict).equal("fail");
    });

    it("asserts a version of 0, which is the value the specification requires", () => {
        expect(checkGeneratedPayload(PLAN_PAYLOAD, { version: 0 }).verdict).equal("pass");
        expect(checkGeneratedPayload(qrPayloadWith(PLAN_PAYLOAD, { version: 2 }), { version: 0 }).verdict).equal(
            "fail",
        );
    });
});

describe("unchangedFrom", () => {
    const PLAN_CODE = "749701123365521327694";

    it("fails a payload whose vendor, product, flow or discriminator moved", () => {
        // The four fields the reader gained: comparing only the substituted one left a generator
        // free to corrupt any of them
        const source = qrPayloadFields(PLAN_PAYLOAD);
        for (const field of ["vendorId", "productId", "flowType", "discriminator"] as const) {
            const moved = { ...source, [field]: source[field] + 1 };
            expect(checkGeneratedPayload(PLAN_PAYLOAD, { ...moved, unchangedFrom: PLAN_PAYLOAD }).verdict, field).equal(
                "fail",
            );
        }
    });

    it("fails a payload whose other fields moved, which the substituted field alone cannot show", () => {
        const clobbered = qrPayloadWith(PLAN_PAYLOAD, { passcode: 12345678, discoveryCapabilities: 0b010 });

        expect(checkGeneratedPayload(clobbered, { passcode: 12345678 }).verdict, "the substituted field alone").equal(
            "pass",
        );
        expect(
            checkGeneratedPayload(clobbered, { passcode: 12345678, unchangedFrom: PLAN_PAYLOAD }).verdict,
            "against the source payload",
        ).equal("fail");
    });

    it("passes a payload where only the substituted field moved", () => {
        expect(
            checkGeneratedPayload(qrPayloadWith(PLAN_PAYLOAD, { passcode: 12345678 }), {
                passcode: 12345678,
                unchangedFrom: PLAN_PAYLOAD,
            }).verdict,
        ).equal("pass");
    });

    it("fails a code whose other digits moved", () => {
        const parts = { vidPidPresent: true, discriminator: 0xf00, passcode: 20202021, productId: 0x8001 };
        const clobbered = manualPairingCode({ ...parts, vendorId: 0xfff2, discriminator: 0xe00 });

        expect(checkGeneratedManualCode(clobbered, { vendorId: 0xfff2 }).verdict, "the vendor alone").equal("pass");
        expect(
            checkGeneratedManualCode(clobbered, { vendorId: 0xfff2, unchangedFrom: PLAN_CODE }).verdict,
            "against the source code",
        ).equal("fail");
    });

    it("passes a code where only the substituted digits moved, check digit aside", () => {
        expect(
            checkGeneratedManualCode("749701123365522327692", { vendorId: 0xfff2, unchangedFrom: PLAN_CODE }).verdict,
        ).equal("pass");
    });

    it("refuses a code field that is there but undefined, rather than dropping the assertion", () => {
        expect(() => checkGeneratedManualCode(PLAN_CODE, { unchangedFrom: undefined }), "unchangedFrom").throw(
            ImplementationError,
        );
        expect(() => checkGeneratedManualCode(PLAN_CODE, { differsFrom: undefined }), "differsFrom").throw(
            ImplementationError,
        );
        expect(() => checkGeneratedPayload(PLAN_PAYLOAD, { unchangedFrom: undefined }), "payload").throw(
            ImplementationError,
        );
    });

    it("does not demand the check digit, which every substitution changes", () => {
        // The source's own check digit is 4 and the substituted code's is 2; naming it would make
        // every `unchangedFrom` expectation self-contradictory
        expect(
            checkGeneratedManualCode("749701123365522327692", { vendorId: 0xfff2, unchangedFrom: PLAN_CODE }).detail,
        ).contain("checkDigit=2 (correct)");
    });
});

/**
 * Drives {@link recordUnpair}/{@link recordBackInCommissioningMode} against a hand-fed TH log and a
 * {@link CertNodeApi} that answers the two identifier reads, recording the order it was asked in.
 */
class UnpairFixture {
    readonly checks = new Array<CheckRecord>();
    readonly calls = new Array<string>();
    readonly cx: CertStepContext;
    readonly commissioned = new CommissionedRefs();
    readonly device: CertDevice;
    readonly #source = new LineQueue();
    readonly #log: LogFollower;

    constructor(
        flavor: DeviceFlavor,
        options: {
            fabricIndex?: number;
            backchannel?: () => void;
            onDecommission?: () => void;
            commission?: (target: CommissioningTarget) => Promise<CertNodeRef>;
            qrPairingCode?: string;
            /** The role the plan names the device under. */
            role?: string;
            parseManualPairingCode?: ControllerAdapter["parseManualPairingCode"];
        } = {},
    ) {
        const { fabricIndex = 1, backchannel = () => {}, onDecommission = () => {}, role = "th" } = options;
        const log = new LogFollower(this.#source, "th");
        this.#log = log;
        const unused = () => Promise.reject(new InternalError("not used by these tests"));

        const node: CertNodeApi = fakeCertNode({
            readAttribute: async () => {
                this.calls.push("readFabricIndex");
                return fabricIndex;
            },
            operationalMdnsInstanceName: async () => OPERATIONAL_INSTANCE,
            decommission: async () => {
                this.calls.push("decommission");
                onDecommission();
            },
        });

        const device: CertDevice = {
            id: role,
            app: "all-clusters",
            commissioning: {
                kind: "on-network",
                passcode: 20202021,
                discriminator: 3840,
                qrPairingCode: options.qrPairingCode ?? "",
            },
            pics: new PicsFile([]),
            async initialize() {},
            async start() {},
            async stop() {},
            async close() {},
            async snapshot() {
                return {};
            },
            async restore() {},
            backchannel: async () => {
                this.calls.push("backchannel");
                backchannel();
            },
            flavor,
            log,
            exit: new Promise<DeviceExitInfo>(() => {}),
        };
        this.device = device;

        const controller: ControllerAdapter = {
            id: "dut",
            log,
            async start() {},
            async close() {},
            commission: options.commission ?? unused,
            // The commissioning helpers record what the DUT reads from the code before they use it
            parseQrPayload: async payload => qrPayloadFields(payload),
            parseManualPairingCode: options.parseManualPairingCode ?? (async code => manualPairingCodeDigits(code)),
            group: (): never => {
                throw new InternalError("not used by these tests");
            },
            node: () => node,
        };

        this.cx = {
            devices: { [role]: device },
            controllers: { dut: controller },
            controllerSelection: resolveControllerSelection(),
            deviceFlavor: undefined,
            picsMet: () => {
                throw new InternalError("not used by these tests");
            },
            recorder: {
                beginStep: () => {},
                check: record => void this.checks.push(record),
                endStep: () => [],
                flush: async () => "",
            },
        };
        this.commissioned.set("dut", "peer1" as CertNodeRef);
    }

    push(...lines: string[]): void {
        for (const line of lines) {
            this.#source.push(line);
        }
    }

    /** Ends the log, which is what makes a check for a line the TH never printed fail promptly. */
    close(): void {
        this.#source.close();
    }

    /** The control the fake presence check of {@link checkMdns} returns. */
    readonly liveControl = new MdnsControl();

    /** The `options.control` each fake {@link checkMdns} call got, in call order. */
    readonly controls = new Array<MdnsControl | undefined>();

    /**
     * A fake {@link checkMdns} that records each call, answers a presence check with `liveVerdict` and
     * {@link liveControl}, and an absence check with `verdict`.
     */
    checkMdns(
        verdict: CheckRecord["verdict"] | "rejected" = "pass",
        liveVerdict: CheckRecord["verdict"] = "pass",
    ): typeof checkMdns {
        return async (_device, { operationalRecords }, options) => {
            const instanceName = String(options?.operationalInstanceName);
            this.calls.push(`mdns ${operationalRecords} ${instanceName}`);
            this.controls.push(options?.control);
            if (operationalRecords !== 0) {
                return {
                    check: { type: "network", verdict: liveVerdict, detail: `${instanceName} answered` },
                    control: this.liveControl,
                };
            }
            if (verdict === "rejected") {
                throw new InternalError("mDNS check broke");
            }
            return {
                check: { type: "network", verdict, detail: `${instanceName} withdrawn` },
                control: new MdnsControl(),
            };
        };
    }

    async markTransition(): Promise<TransitionMark> {
        return this.#log.markSettled();
    }

    /** Lets the follower's pump ingest what was pushed, so a later `mark()` is past it. */
    async drain(): Promise<void> {
        await new Promise(resolve => setImmediate(resolve));
    }
}

const OPERATIONAL_INSTANCE = "7B3105DAA3B83C21-0000000000000001._matter._tcp.local";
const CHIP_FABRIC_REMOVED = "[1787433103.742] [23362:73430237:chip] [ZCL] OpCreds: RemoveFabric successful";
const CHIP_SESSIONS_EXPIRED = "[1787433103.742] [23362:73430237:chip] [IN] Expiring all sessions for fabric 0x1!!";
const CHIP_SETUP_QR_CODE = "[1787433105.001] [23362:73430237:chip] [SVR] SetupQRCode: [MT:-24J042C00KA0648G00]";
const CHIP_ADVERTISING_COMMISSIONABLE =
    "[1787433105.010] [23362:73430237:chip] [DIS] mDNS service published: _matterc._udp; instance name: 245375FD9D5602FE";
const MATTERJS_ADVERTISING_COMMISSIONABLE =
    "2026-08-27 13:05:44.123 INFO MdnsAdvertisement Publishing kind: commissionable service: mdns:036341AECBC96116._matterc._udp.local";

describe("thCodeParts", () => {
    it("reads the TH's vendor and product id out of its own payload without asking the DUT", async () => {
        const fixture = new UnpairFixture("chip-local", { qrPairingCode: "MT:-24J042C00KA0648G00" });
        const cx: CertStepContext = {
            ...fixture.cx,
            controllers: {
                dut: {
                    ...fixture.cx.controllers.dut,
                    parseQrPayload: () => Promise.reject(new InternalError("the DUT was asked")),
                },
            },
        };

        expect(await thCodeParts(cx)).deep.equal({
            vidPidPresent: true,
            discriminator: 3840,
            passcode: 20202021,
            vendorId: 0xfff1,
            productId: 0x8001,
        });
    });
});

describe("recordUnpair", () => {
    it("fails before the removal when the operational instance does not answer first", async () => {
        const fixture = new UnpairFixture("chip-local", {
            onDecommission: () => fixture.push(CHIP_FABRIC_REMOVED, CHIP_SESSIONS_EXPIRED),
        });

        await expect(
            recordUnpair(fixture.cx, fixture.commissioned, undefined, fixture.checkMdns("pass", "fail")),
        ).rejectedWith(CertCheckFailedError, /answered for .* before the removal/);

        expect(fixture.calls).not.contains("decommission");
        expect(fixture.commissioned.get("dut"), "cleanup still owns the fabric").not.equal(undefined);
        expect(fixture.checks.map(check => `${check.type}:${check.verdict}`)).deep.equal(["network:fail"]);
    });

    it("records the removal and the ended sessions, and gives up the ref", async () => {
        const fixture = new UnpairFixture("chip-local", {
            onDecommission: () => fixture.push(CHIP_FABRIC_REMOVED, CHIP_SESSIONS_EXPIRED),
        });

        await recordUnpair(fixture.cx, fixture.commissioned, undefined, fixture.checkMdns());

        expect(fixture.commissioned.get("dut")).equal(undefined);
        expect(fixture.checks.map(check => `${check.type}:${check.verdict}`)).deep.equal([
            "network:pass",
            "response:pass",
            "network:pass",
            "device-log:pass",
            "device-log:pass",
        ]);
    });

    // The in-process controller drops the peer as the device announces the removal, so the index the
    // device assigned this controller cannot be read once the fabric is gone
    it("reads the fabric index before removing the fabric", async () => {
        const fixture = new UnpairFixture("chip-local", {
            onDecommission: () => fixture.push(CHIP_FABRIC_REMOVED, CHIP_SESSIONS_EXPIRED),
        });

        await recordUnpair(fixture.cx, fixture.commissioned, undefined, fixture.checkMdns());

        expect(fixture.calls).deep.equal([
            "readFabricIndex",
            `mdns 1 ${OPERATIONAL_INSTANCE}`,
            "decommission",
            `mdns 0 ${OPERATIONAL_INSTANCE}`,
        ]);
        expect(fixture.controls.length).equal(2);
        expect(fixture.controls[0]).equal(undefined);
        expect(fixture.controls[1], "the withdrawal check takes the presence check's control").equal(
            fixture.liveControl,
        );
    });

    it("acts on the device it is given where the plan names no th", async () => {
        const fixture = new UnpairFixture("chip-local", {
            role: "th1",
            onDecommission: () => fixture.push(CHIP_FABRIC_REMOVED, CHIP_SESSIONS_EXPIRED),
        });

        await recordUnpair(fixture.cx, fixture.commissioned, fixture.device, fixture.checkMdns());

        expect(fixture.checks.map(check => `${check.type}:${check.verdict}`)).deep.equal([
            "network:pass",
            "response:pass",
            "network:pass",
            "device-log:pass",
            "device-log:pass",
        ]);
    });

    it("judges both lines against the fabric index the device assigned", async () => {
        const fixture = new UnpairFixture("chip-local", {
            fabricIndex: 2,
            onDecommission: () => {
                fixture.push(CHIP_FABRIC_REMOVED, CHIP_SESSIONS_EXPIRED);
                fixture.close();
            },
        });

        await expect(recordUnpair(fixture.cx, fixture.commissioned, undefined, fixture.checkMdns())).rejectedWith(
            CertCheckFailedError,
        );

        // The removal line names no fabric on chip, so only the session line can tell fabric 2 from 1
        expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass", "pass", "pass", "pass", "fail"]);
    });

    // matter.js closes the removed fabric's sessions before it answers the invoke, so a search
    // starting where the removal matched would never reach them
    it("finds a session end the TH logged before the removal it answered", async () => {
        const fixture = new UnpairFixture("matterjs", {
            onDecommission: () =>
                fixture.push(
                    "2026-08-22 21:48:06.401 INFO Session @1:1946ee4c0f86d574•c677 Session ended",
                    "2026-08-22 21:48:06.406 INFO ProtocolService Invoke » binford-6100.operationalCredentials." +
                        "removeFabric @1:9a52bb47a4ee167d•c675⇵68ce✉09f1964b statusCode: 0 fabricIndex: 1",
                ),
        });

        await recordUnpair(fixture.cx, fixture.commissioned, undefined, fixture.checkMdns());

        expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass", "pass", "pass", "pass", "pass"]);
    });

    // The contract TC-DD-3.20's steps 4 and 5 rest on: the mark predates the removal, so a check
    // anchored on it sees what the TH did in response
    it("returns a mark taken before the fabric came off", async () => {
        const fixture = new UnpairFixture("chip-local", {
            onDecommission: () => fixture.push(CHIP_FABRIC_REMOVED, CHIP_SESSIONS_EXPIRED),
        });

        const mark = await recordUnpair(fixture.cx, fixture.commissioned, undefined, fixture.checkMdns());

        // Both lines the TH printed because of the removal are at or after it
        const lines = fixture.cx.devices.th.log.lines;
        expect(lines.length).greaterThan(mark);
        expect(lines.slice(mark).map(line => line.text)).deep.equal([CHIP_FABRIC_REMOVED, CHIP_SESSIONS_EXPIRED]);
    });

    it("fails, but still gives up the ref, when the TH never logs the removal", async () => {
        const fixture = new UnpairFixture("chip-local");
        fixture.close();

        await expect(recordUnpair(fixture.cx, fixture.commissioned, undefined, fixture.checkMdns())).rejectedWith(
            CertCheckFailedError,
        );

        // The fabric is off the TH whatever the log said, so cleanup must not try to remove it again
        expect(fixture.commissioned.get("dut")).equal(undefined);
    });

    it("records both outcomes before failing on the first bad one", async () => {
        const fixture = new UnpairFixture("chip-local", {
            onDecommission: () => {
                fixture.push(CHIP_FABRIC_REMOVED);
                fixture.close();
            },
        });

        await expect(recordUnpair(fixture.cx, fixture.commissioned, undefined, fixture.checkMdns())).rejectedWith(
            CertCheckFailedError,
        );

        expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass", "pass", "pass", "pass", "fail"]);
    });

    // The bundle must carry the session-end outcome even though the removal check ahead of it is what
    // fails the step: recording the two in sequence would throw on the first and drop the second
    it("records the session-end outcome even when the removal check is the one that failed", async () => {
        const fixture = new UnpairFixture("chip-local", {
            onDecommission: () => {
                fixture.push(CHIP_SESSIONS_EXPIRED);
                fixture.close();
            },
        });

        await expect(recordUnpair(fixture.cx, fixture.commissioned, undefined, fixture.checkMdns())).rejectedWith(
            CertCheckFailedError,
        );

        expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass", "pass", "pass", "fail", "pass"]);
    });

    it("fails when the removed fabric's operational instance keeps answering", async () => {
        const fixture = new UnpairFixture("chip-local", {
            onDecommission: () => fixture.push(CHIP_FABRIC_REMOVED, CHIP_SESSIONS_EXPIRED),
        });

        await expect(recordUnpair(fixture.cx, fixture.commissioned, undefined, fixture.checkMdns("fail"))).rejectedWith(
            CertCheckFailedError,
            /stopped answering for/,
        );

        expect(fixture.checks.map(check => `${check.type}:${check.verdict}`)).deep.equal([
            "network:pass",
            "response:pass",
            "network:fail",
            "device-log:pass",
            "device-log:pass",
        ]);
    });

    it("records a withdrawal check that broke as a failed check", async () => {
        const fixture = new UnpairFixture("chip-local", {
            onDecommission: () => fixture.push(CHIP_FABRIC_REMOVED, CHIP_SESSIONS_EXPIRED),
        });

        await expect(
            recordUnpair(fixture.cx, fixture.commissioned, undefined, fixture.checkMdns("rejected")),
        ).rejectedWith(CertCheckFailedError, /mDNS check broke/);

        expect(fixture.checks.map(check => `${check.type}:${check.verdict}`)).deep.equal([
            "network:pass",
            "response:pass",
            "network:fail",
            "device-log:pass",
            "device-log:pass",
        ]);
    });
});

describe("restoreCommissioningMode, through recordVendorOutcome", () => {
    // The composed path every pre-existing caller uses: an earlier attempt onboarded the TH, so the
    // next one has to put it back into commissioning mode first.
    it("resets the TH and gives up the ref before the next attempt", async () => {
        const fixture = new UnpairFixture("chip-local", {
            backchannel: () => fixture.push(CHIP_SETUP_QR_CODE, CHIP_ADVERTISING_COMMISSIONABLE),
            commission: () => Promise.reject(new DeviceNotDiscoveredError("No commissionable device was discovered")),
        });
        const probed = new Array<string>();

        await recordVendorOutcome(
            fixture.cx,
            "34970112332",
            fixture.commissioned,
            new CommissioningRefusals({ refusalTimeout: Millis(50), settleTimeout: Millis(50) }),
            "vendor outcome",
            Millis(50),
            { vendorId: 0xfff2, thVendorId: 0xfff1 },
            async (_cx, what) => void probed.push(what),
        );

        expect(fixture.calls).deep.equal(["decommission", "backchannel"]);
        expect(fixture.commissioned.get("dut")).equal(undefined);

        // The restore's own probe, and no second one: a restore that ran has already proven the TH
        // is there, so the attempt does not probe again
        expect(probed).deep.equal(["th advertising as commissionable again"]);
    });

    // The fabric is off the TH once decommission() resolves, whatever the reset that follows does, so
    // a ref surrendered only on success would have the finalizer remove a fabric that is gone
    it("gives up the ref even when the reset that follows never completes", async () => {
        const fixture = new UnpairFixture("chip-local", { backchannel: () => fixture.close() });

        await expect(
            recordVendorOutcome(
                fixture.cx,
                "34970112332",
                fixture.commissioned,
                new CommissioningRefusals({ refusalTimeout: Millis(50), settleTimeout: Millis(50) }),
                "vendor outcome",
                Millis(50),
                { vendorId: 0xfff2, thVendorId: 0xfff1 },
                async () => {},
            ),
        ).rejectedWith(CertCheckFailedError);

        expect(fixture.commissioned.get("dut")).equal(undefined);
    });
});

describe("commissionByQr's own causal boundary", () => {
    const completion = (fabric: string) =>
        `2026-08-27 19:31:27.056 NOTICE GeneralCommissioningClusterHandler Commissioned fabric: ${fabric} (#1) node: 1`;

    // The mark this takes has to sit behind a completion the TH had already written, or the check
    // matches that one and reports a commissioning this call never performed. The markSettled tests
    // above prove the primitive; this one proves the call site actually uses it.
    it("matches the completion its own commissioning caused, not one already in flight", async () => {
        const fixture = new UnpairFixture("matterjs", {
            commission: async () => {
                fixture.push(completion("bbbbbbbbbbbbbbbb"));
                return "peer1" as CertNodeRef;
            },
        });

        // Written before the call and deliberately left undrained, which is exactly the state a plain
        // mark() cannot distinguish from a line this commissioning caused
        fixture.push(completion("aaaaaaaaaaaaaaaa"));

        await withChecks(fixture.cx, checks =>
            commissionByQr(fixture.cx, "MT:-24J042C00KA0648G00", new CommissionedRefs(), checks),
        );

        const matched = fixture.checks.find(check => check.type === "device-log")?.matched ?? "";
        expect(matched).contains("bbbbbbbbbbbbbbbb");
        expect(matched).not.contains("aaaaaaaaaaaaaaaa");
    });
});

describe("commissionChecked", () => {
    const completion = (fabric: string) =>
        `2026-08-27 19:31:27.056 NOTICE GeneralCommissioningClusterHandler Commissioned fabric: ${fabric} (#1) node: 1`;
    const TARGET = { passcode: 20202021, discriminator: 3840 };

    it("records the node the controller assigned and the completion its own commissioning caused", async () => {
        const fixture = new UnpairFixture("matterjs", {
            commission: async () => {
                fixture.push(completion("bbbbbbbbbbbbbbbb"));
                return "peer7";
            },
        });
        // Already written and left undrained, as a completion from an earlier commissioning would be
        fixture.push(completion("aaaaaaaaaaaaaaaa"));

        let ref: CertNodeRef | undefined;
        await withChecks(fixture.cx, async checks => {
            ref = await commissionChecked(
                fixture.cx.controllers.dut,
                TARGET,
                fixture.device,
                "DUT commissions TH",
                checks,
            );
        });

        expect(ref).equal("peer7");
        expect(fixture.checks.map(({ type, verdict }) => ({ type, verdict }))).deep.equal([
            { type: "response", verdict: "pass" },
            { type: "device-log", verdict: "pass" },
        ]);
        expect(fixture.checks[0].detail).contains("commissioned as node peer7");
        expect(fixture.checks[1].matched).contains("bbbbbbbbbbbbbbbb");
    });

    it("records the controller's failure alone and fails with it as the cause, without waiting for a completion", async () => {
        const failure = new Error("PASE failed");
        const fixture = new UnpairFixture("matterjs", {
            commission: async () => {
                throw failure;
            },
        });

        const error = await withChecks(fixture.cx, async checks => {
            await commissionChecked(fixture.cx.controllers.dut, TARGET, fixture.device, "DUT commissions TH", checks);
        }).then(
            () => undefined,
            (e: unknown) => e,
        );

        expect(error).instanceOf(CertCheckFailedError);
        expect(error)
            .property("message")
            .match(/^DUT commissions TH failed: .*PASE failed/);
        expect(error).property("cause").equal(failure);
        expect(fixture.checks.map(({ type, verdict }) => ({ type, verdict }))).deep.equal([
            { type: "response", verdict: "fail" },
        ]);
        expect(fixture.checks[0].detail).match(/^DUT commissions TH failed: /);
    });

    it("lets a controller refusal through before adding any check", async () => {
        const refusal = new UnsupportedByControllerError("commission", "test", "not offered", "attestation");
        const fixture = new UnpairFixture("matterjs", {
            commission: async () => {
                throw refusal;
            },
        });
        const checks = new Array<RecordedCheck>();

        await expect(
            commissionChecked(fixture.cx.controllers.dut, TARGET, fixture.device, "DUT commissions TH", checks),
        ).rejectedWith(refusal);
        expect(checks).deep.equal([]);
    });
});

describe("the commissioning helpers' TH completion check", () => {
    const callersCheck: CheckRecord = { type: "response", verdict: "fail", detail: "caller's own check" };

    function fixtureWithoutCompletion() {
        const fixture: UnpairFixture = new UnpairFixture("matterjs", {
            commission: async () => {
                fixture.close();
                return "peer1";
            },
        });
        return fixture;
    }

    it("leaves a QR caller's later checks recorded when the TH logs no completion", async () => {
        const fixture = fixtureWithoutCompletion();

        await expect(
            withChecks(fixture.cx, async checks => {
                await commissionByQr(fixture.cx, "MT:-24J042C00KA0648G00", new CommissionedRefs(), checks);
                record(fixture.cx, callersCheck, "caller's own check");
            }),
        ).rejectedWith(CertCheckFailedError, /caller's own check/);

        expect(fixture.checks.map(check => check.detail)).contains("caller's own check");
        expect(fixture.checks.find(check => check.type === "device-log")?.verdict).equal("fail");
    });

    it("leaves a manual code caller's later checks recorded when the TH logs no completion", async () => {
        const fixture = fixtureWithoutCompletion();

        await expect(
            withChecks(fixture.cx, async checks => {
                await commissionByManualCode(fixture.cx, "34970112332", new CommissionedRefs(), checks);
                record(fixture.cx, callersCheck, "caller's own check");
            }),
        ).rejectedWith(CertCheckFailedError, /caller's own check/);

        expect(fixture.checks.map(check => check.detail)).contains("caller's own check");
        expect(fixture.checks.find(check => check.type === "device-log")?.verdict).equal("fail");
    });

    it("fails on the DUT's own error, as the cause, without waiting for the TH's completion line", async () => {
        const failure = new ChipToolCommandError("chip-tool commissioning failed");
        const fixture = new UnpairFixture("matterjs", {
            commission: async () => {
                throw failure;
            },
        });
        const commissioned = new CommissionedRefs();

        const error = await withChecks(fixture.cx, checks =>
            commissionByQr(fixture.cx, "MT:-24J042C00KA0648G00", commissioned, checks),
        ).then(
            () => undefined,
            (e: unknown) => e,
        );

        expect(error).instanceOf(CertCheckFailedError);
        expect(error).property("cause").equal(failure);
        const response = fixture.checks.find(check => check.detail?.startsWith("commissioning from"));
        expect(response?.verdict).equal("fail");
        expect(response?.detail).contains("MT:-24J042C00KA0648G00");
        expect(fixture.checks.find(check => check.type === "device-log")).equal(undefined);
        expect(commissioned.get("dut")).equal(undefined);
    });
});

describe("commissionByQr's payload evidence", () => {
    const completion = (fabric: string) =>
        `2026-08-27 19:31:27.056 NOTICE GeneralCommissioningClusterHandler Commissioned fabric: ${fabric} (#1) node: 1`;

    function fixtureThatCommissions() {
        const fixture: UnpairFixture = new UnpairFixture("matterjs", {
            commission: async () => {
                fixture.push(completion("bbbbbbbbbbbbbbbb"));
                return "peer1" as CertNodeRef;
            },
        });
        return fixture;
    }

    // A commissioner that ignored the code and onboarded whatever it could find writes the same
    // completion line, so the step needs the code itself in evidence
    it("records what the DUT read from the code it commissions with", async () => {
        const fixture = fixtureThatCommissions();

        await withChecks(fixture.cx, checks =>
            commissionByQr(fixture.cx, "MT:-24J042C00KA0648G00", new CommissionedRefs(), checks),
        );

        expect(fixture.checks[0]?.detail).contains("discriminator=3840 passcode=20202021");
    });

    it("fails when the code names a setup other than the TH's own", async () => {
        const fixture = fixtureThatCommissions();

        await expect(
            commissionByQr(
                fixture.cx,
                qrPayloadWith("MT:-24J042C00KA0648G00", { passcode: 12345678 }),
                new CommissionedRefs(),
                [],
            ),
        ).rejectedWith(CertCheckFailedError, /Onboarding payload parse/);
    });
});

describe("commissioning a code with a DUT that cannot parse it", () => {
    const completion =
        "2026-08-27 19:31:27.056 NOTICE GeneralCommissioningClusterHandler Commissioned fabric: bb (#1) node: 1";

    it("commissions without asking the DUT to parse the code", async () => {
        const restore = replaceControllerAdapterRegistrationForTesting("matterjs-server", {
            factory: () => {
                throw new InternalError("no adapter is built here");
            },
            gaps: { "onboarding-payload-parse": "no parse command" },
        });
        // The variable names a controller that parses, so only the run's selection can keep the DUT from being asked
        const original = env.MATTER_CERT_CONTROLLER;
        env.MATTER_CERT_CONTROLLER = "matterjs";
        try {
            for (const commission of [
                (fixture: UnpairFixture, checks: RecordedCheck[]) =>
                    commissionByManualCode(fixture.cx, "34970112332", new CommissionedRefs(), checks),
                (fixture: UnpairFixture, checks: RecordedCheck[]) =>
                    commissionByQr(fixture.cx, "MT:-24J042C00KA0648G00", new CommissionedRefs(), checks),
            ]) {
                const fixture: UnpairFixture = new UnpairFixture("matterjs", {
                    commission: async () => {
                        fixture.push(completion);
                        return "peer1";
                    },
                });
                fixture.cx.controllerSelection = { dut: "matterjs-server", helper: "matterjs" };

                await withChecks(fixture.cx, checks => commission(fixture, checks));

                expect(fixture.checks.some(check => check.detail?.includes("passcode=") === true)).equal(false);
                expect(fixture.checks.find(check => check.type === "device-log")?.verdict).equal("pass");
            }
        } finally {
            if (original === undefined) {
                delete env.MATTER_CERT_CONTROLLER;
            } else {
                env.MATTER_CERT_CONTROLLER = original;
            }
            restore();
        }
    });
});

describe("commissionByManualCode's code evidence", () => {
    const completion =
        "2026-08-27 19:31:27.056 NOTICE GeneralCommissioningClusterHandler Commissioned fabric: bb (#1) node: 1";

    function fixtureThatCommissions() {
        const fixture: UnpairFixture = new UnpairFixture("matterjs", {
            commission: async () => {
                fixture.push(completion);
                return "peer1";
            },
        });
        return fixture;
    }

    it("records what the DUT read from the code it commissions with", async () => {
        const fixture = fixtureThatCommissions();

        await withChecks(fixture.cx, checks =>
            commissionByManualCode(fixture.cx, "34970112332", new CommissionedRefs(), checks),
        );

        expect(fixture.checks[0]?.detail).contains("shortDiscriminator=15 passcode=20202021");
    });

    it("fails when the code names a setup other than the TH's own", async () => {
        const fixture = fixtureThatCommissions();
        const code = manualPairingCode({ vidPidPresent: false, discriminator: 0xf00, passcode: 12345678 });

        await expect(commissionByManualCode(fixture.cx, code, new CommissionedRefs(), [])).rejectedWith(
            CertCheckFailedError,
            /Manual pairing code parse/,
        );
    });
});

describe("recordManualParse", () => {
    const CODE = manualPairingCode({
        vidPidPresent: true,
        discriminator: 0xf00,
        passcode: 20202021,
        vendorId: 0xfff1,
        productId: 0x8001,
    });

    it("passes when the DUT reads every field a 21-digit code carries", async () => {
        const fixture = new UnpairFixture("matterjs");

        await recordManualParse(fixture.cx, CODE);

        expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass"]);
    });

    it("hands a controller refusal on without recording it as the DUT failing to parse", async () => {
        const refusal = new UnsupportedByControllerError(
            "parseManualPairingCode",
            "test",
            "not offered",
            "onboarding-payload-parse",
        );
        const fixture = new UnpairFixture("matterjs", {
            parseManualPairingCode: async () => {
                throw refusal;
            },
        });

        await expect(recordManualParse(fixture.cx, CODE)).rejectedWith(refusal);
        expect(fixture.checks).deep.equal([]);
    });

    it("fails when the DUT misreads the product id a 21-digit code carries", async () => {
        const fixture = new UnpairFixture("matterjs", {
            parseManualPairingCode: async code => ({ ...manualPairingCodeDigits(code), productId: 0x8002 }),
        });

        await expect(recordManualParse(fixture.cx, CODE)).rejectedWith(CertCheckFailedError);
    });

    it("fails when the DUT misreads the vendor id a 21-digit code carries", async () => {
        const fixture = new UnpairFixture("matterjs", {
            parseManualPairingCode: async code => ({ ...manualPairingCodeDigits(code), vendorId: 0xfff2 }),
        });

        await expect(recordManualParse(fixture.cx, CODE)).rejectedWith(CertCheckFailedError);
    });
});

describe("isCommissioningGiveUp", () => {
    it("counts a discovery that ended without the device as a give-up", () => {
        expect(isCommissioningGiveUp(new DeviceNotDiscoveredError("No commissionable device was discovered"))).equals(
            true,
        );
    });

    it("does not count a controller that had no scanner to look with", () => {
        expect(isCommissioningGiveUp(new NoDiscoveryTransportError("no scanner is installed"))).equals(false);
    });

    it("does not count a refused onboarding payload", () => {
        expect(isCommissioningGiveUp(new OnboardingPayloadRefusedError("bad code"))).equals(false);
    });
});

describe("chipToolDiscoveryGaveUp", () => {
    const COMMAND = "[1791234767.118] [14468:64976200:main] [TOO] Command: pairing code 4099 33331712336";
    const BROWSING = "[1791234767.121] [14468:64976223:chip] [DIS] Browsing for: _matterc._udp,_S14 on local domain";
    const PASE = "[1791234767.200] [14468:64976223:chip] [CTL] Attempting PASE connection to UDP:[fe80::1%en0]:5540";
    const TIMED_OUT = "[1791234797.125] [14468:64976278:chip] [CTL] Discovery timed out";

    async function verdictFor(...lines: string[]) {
        const source = new LineQueue();
        const log = new LogFollower(source, "dut");
        for (const line of lines) {
            source.push(line);
        }
        source.close();
        return (await chipToolDiscoveryGaveUp(log, 0)).verdict;
    }

    it("passes when discovery timed out without a PASE attempt", async () => {
        expect(await verdictFor(COMMAND, BROWSING, TIMED_OUT)).equal("pass");
    });

    it("fails when chip-tool started PASE, which means it found a device", async () => {
        expect(await verdictFor(COMMAND, BROWSING, PASE, TIMED_OUT)).equal("fail");
    });

    it("passes when chip-tool started PASE only after its discovery timed out", async () => {
        expect(await verdictFor(COMMAND, BROWSING, TIMED_OUT, PASE)).equal("pass");
    });

    it("fails when discovery never timed out", async () => {
        expect(await verdictFor(COMMAND, BROWSING, PASE)).equal("fail");
    });
});

describe("chipToolGaveUpOrPaseFailed", () => {
    // From TC-CADMIN-1.7 step 7 runs on CI: the TH refused PASE, chip-tool kept discovering and timed out
    const COMMAND = "[1791234767.118] [14468:64976200:main] [TOO] Command: pairing code 4099 33331712336";
    const PASE =
        "[1793152306.889] [5101:5103] [CTL] Attempting PASE connection to UDP:[fe80::4c3:86ff:fe4a:e9a%veth4f892bc]:5540";
    const PASE_FAILED =
        "[1793152306.899] [5101:5103] [SC] Failed during PASE session setup: src/protocols/secure_channel/PASESession.cpp:866: CHIP Error 0x00000038: Invalid PASE parameter";
    const PASE_TIMED_OUT =
        "[1793155358.155] [5002:5004] [SC] PASESession timed out while waiting for a response from the peer. Expected message type was 33";
    const PASE_SUCCEEDED = "[1793152307.120] [5101:5103] [TOO] PASE establishment successful";
    const PAIRING_FAILED = "[1793155358.155] [5002:5004] [TOO] Secure Pairing Failed";
    const PAIRING_SUCCEEDED = "[1793152307.120] [5101:5103] [TOO] Secure Pairing Success";
    const PAIRING_FAILURE =
        "[1793155358.155] [5002:5004] [TOO] Pairing Failure: src/protocols/secure_channel/PASESession.cpp:312: CHIP Error 0x00000032: Timeout";
    const TIMED_OUT = "[1793152336.885] [5101:5103] [CTL] Discovery timed out";

    async function verdictFor(...lines: string[]) {
        const source = new LineQueue();
        const log = new LogFollower(source, "th_cr2");
        for (const line of lines) {
            source.push(line);
        }
        source.close();
        return (await chipToolGaveUpOrPaseFailed(log, 0)).verdict;
    }

    it("passes when discovery timed out without a PASE attempt", async () => {
        expect(await verdictFor(COMMAND, TIMED_OUT, PAIRING_FAILED)).equal("pass");
    });

    it("passes when every PASE attempt was refused and discovery then timed out", async () => {
        expect(await verdictFor(COMMAND, PASE, PASE_FAILED, PASE, PASE_FAILED, TIMED_OUT, PAIRING_FAILED)).equal(
            "pass",
        );
    });

    it("passes when a PASE still running at the discovery timeout fails afterwards", async () => {
        expect(
            await verdictFor(
                COMMAND,
                PASE,
                PASE_TIMED_OUT,
                PASE,
                PASE_TIMED_OUT,
                PASE,
                TIMED_OUT,
                PASE_TIMED_OUT,
                PAIRING_FAILED,
                PAIRING_FAILURE,
            ),
        ).equal("pass");
    });

    it("fails when a PASE attempt did not fail", async () => {
        expect(await verdictFor(COMMAND, PASE, TIMED_OUT, PAIRING_FAILED)).equal("fail");
        expect(await verdictFor(COMMAND, PASE, PASE_FAILED, PASE, TIMED_OUT, PAIRING_FAILED)).equal("fail");
    });

    it("fails when chip-tool established PASE", async () => {
        expect(await verdictFor(COMMAND, PASE, PASE_SUCCEEDED, PAIRING_SUCCEEDED)).equal("fail");
        expect(await verdictFor(COMMAND, PASE, PASE_SUCCEEDED, PASE, PASE_FAILED, PAIRING_FAILED)).equal("fail");
    });

    it("fails when the pairing failed without a PASE attempt or a discovery timeout", async () => {
        expect(await verdictFor(COMMAND, PAIRING_FAILED, PAIRING_FAILURE)).equal("fail");
    });

    it("fails when the attempt never ended", async () => {
        expect(await verdictFor(COMMAND, PASE, PASE_FAILED, TIMED_OUT)).equal("fail");
    });
});

describe("thElevenDigitCodeParts", () => {
    it("renders the TH's own 11-digit code", () => {
        const fixture = new UnpairFixture("matterjs");

        expect(manualPairingCode(thElevenDigitCodeParts(fixture.cx))).equal("34970112332");
    });
});

describe("thPrintedManualCode", () => {
    it("reads the code a chip TH prints", async () => {
        const fixture = new UnpairFixture("chip-local");
        fixture.push("[1791217578.827] [30176:63686140:main] [SVR] Manual pairing code: [34970112332]");

        expect(await thPrintedManualCode(fixture.device)).equal("34970112332");
    });

    it("reads the code a matter.js TH prints", async () => {
        const fixture = new UnpairFixture("matterjs");
        fixture.push(
            "2026-10-05 18:26:34.811 NOTICE Commissioning cert is uncommissioned passcode: 20202021 " +
                "discriminator: 3840 manual pairing code: 34970112332",
        );

        expect(await thPrintedManualCode(fixture.device)).equal("34970112332");
    });
});

describe("recordDiscriminatorHonored", () => {
    // The fixture TH's own discriminator is 3840, so the substitute is 3840 ^ 0xfff
    const ABSENT = 255;

    const advertising = async () => {};
    const notAdvertising = async () => {
        throw new CertCheckFailedError("TH is not advertising as commissionable");
    };

    function fixtureFor(commission: (target: CommissioningTarget) => Promise<CertNodeRef>) {
        return new UnpairFixture("matterjs", { commission, qrPairingCode: "MT:-24J042C00KA0648G00" });
    }

    it("passes when the DUT gives up on the discriminator nothing advertises", async () => {
        const asked = new Array<string>();
        const budgets = new Array<number | undefined>();
        const fixture = fixtureFor(async target => {
            asked.push(target.qrPairingCode ?? "");
            budgets.push(target.giveUpAfterMs);
            throw new DeviceNotDiscoveredError("no commissionable device was discovered");
        });

        const probed = new Array<string>();
        await recordDiscriminatorHonored(
            fixture.cx,
            new CommissioningRefusals(),
            undefined,
            async (_cx, what, th) => void probed.push(`${th.id}: ${what}`),
        );

        expect(probed).deep.equal([`th: th advertising before the DUT is offered discriminator ${ABSENT}`]);
        expect(qrPayloadFields(asked[0] ?? "").discriminator).equal(ABSENT);
        expect(budgets[0]).equal(ABSENT_DEVICE_GIVE_UP);
        expect(fixture.checks.at(-1)?.verdict).equal("pass");
        expect(fixture.checks.at(-1)?.detail).contains(
            `discriminator 3840 replaced by ${ABSENT}, which no device in this run advertises`,
        );
    });

    // The case that gives the check its meaning: a commissioner that ignores the field onboards the
    // only commissionable device there is, and every other check in the step still passes
    it("fails when the DUT commissions a device its code did not name", async () => {
        const fixture = fixtureFor(async () => "peer1" as CertNodeRef);

        await expect(
            recordDiscriminatorHonored(fixture.cx, new CommissioningRefusals(), undefined, advertising),
        ).rejectedWith(CertCheckFailedError);
    });

    // Without this the DUT gives up because there was nothing to find, and the check passes on the
    // TH's absence rather than on the DUT's use of the field
    it("fails when the TH was not advertising to begin with", async () => {
        const commissioned = new Array<string>();
        const fixture = fixtureFor(async target => {
            commissioned.push(target.qrPairingCode ?? "");
            throw new DeviceNotDiscoveredError("no commissionable device was discovered");
        });

        await expect(
            recordDiscriminatorHonored(fixture.cx, new CommissioningRefusals(), undefined, notAdvertising),
        ).rejectedWith(CertCheckFailedError);

        expect(commissioned).deep.equal([]);
    });

    // A controller that would not start rejects too, and that says nothing about the discriminator
    it("fails on a rejection that is not the DUT giving up on discovery", async () => {
        const fixture = fixtureFor(async () => {
            throw new OnboardingPayloadRefusedError("the DUT refused the code itself");
        });

        await expect(
            recordDiscriminatorHonored(fixture.cx, new CommissioningRefusals(), undefined, advertising),
        ).rejectedWith(CertCheckFailedError);
    });

    describe("on chip-tool", () => {
        const PASE =
            "[1791234767.200] [14468:64976223:chip] [CTL] Attempting PASE connection to UDP:[fe80::1%en0]:5540";
        const TIMED_OUT = "[1791234797.125] [14468:64976278:chip] [CTL] Discovery timed out";

        // The variable names another controller, so a helper reading it instead of the run's selection fails here
        let original: string | undefined;
        beforeEach(() => {
            original = env.MATTER_CERT_CONTROLLER;
            env.MATTER_CERT_CONTROLLER = "matterjs";
        });
        afterEach(() => {
            if (original === undefined) {
                delete env.MATTER_CERT_CONTROLLER;
            } else {
                env.MATTER_CERT_CONTROLLER = original;
            }
        });

        function onChipTool(fixture: UnpairFixture) {
            fixture.cx.controllerSelection = { dut: "chip-tool", helper: "chip-tool" };
            return fixture;
        }

        function chipToolFixture(lines: string[]) {
            const fixture: UnpairFixture = fixtureFor(async () => {
                fixture.push(...lines);
                throw new ChipToolCommandError("chip-tool commissioning failed");
            });
            return onChipTool(fixture);
        }

        it("passes when chip-tool's own log shows it gave up on discovery", async () => {
            const fixture = chipToolFixture([TIMED_OUT]);

            await recordDiscriminatorHonored(fixture.cx, new CommissioningRefusals(), undefined, advertising);

            expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass", "pass"]);
        });

        it("records chip-tool's log check also when the response check fails", async () => {
            const fixture: UnpairFixture = fixtureFor(async () => {
                fixture.push(TIMED_OUT);
                throw new OnboardingPayloadRefusedError("chip-tool refused the payload");
            });
            onChipTool(fixture);

            await expect(
                recordDiscriminatorHonored(fixture.cx, new CommissioningRefusals(), undefined, advertising),
            ).rejectedWith(CertCheckFailedError);

            expect(fixture.checks.map(check => check.verdict)).deep.equal(["fail", "pass"]);
        });

        it("ignores a PASE attempt chip-tool logged before this attempt", async () => {
            const fixture = chipToolFixture([TIMED_OUT]);
            fixture.push(PASE);
            await fixture.drain();

            await recordDiscriminatorHonored(fixture.cx, new CommissioningRefusals(), undefined, advertising);

            expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass", "pass"]);
        });

        it("fails when chip-tool started PASE, so it found a device, and records both checks", async () => {
            const fixture = chipToolFixture([PASE, TIMED_OUT]);

            await expect(
                recordDiscriminatorHonored(fixture.cx, new CommissioningRefusals(), undefined, advertising),
            ).rejectedWith(CertCheckFailedError, /chip-tool gave up on discovery/);

            expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass", "fail"]);
        });
    });

    it("refuses a substitute another device in the run advertises", async () => {
        const fixture = new UnpairFixture("matterjs", { qrPairingCode: "MT:-24J042C00KA0648G00" });
        const th = fixture.cx.devices.th;
        const other = { ...th, id: "th2", commissioning: { ...th.commissioning, discriminator: ABSENT } };
        const cx = { ...fixture.cx, devices: { th, th2: other } };

        await expect(recordDiscriminatorHonored(cx, new CommissioningRefusals(), undefined, advertising)).rejectedWith(
            InternalError,
            /th2 advertises it/,
        );
    });
});

describe("recordNotCommissioned", () => {
    const CHIP_COMMISSIONED = "[1787433110.001] [23362:73430237:chip] [SVR] Commissioning completed successfully";
    const MATTERJS_COMMISSIONED =
        "2026-08-27 19:31:27.056 NOTICE GeneralCommissioningClusterHandler Commissioned fabric: 6ad0fe468a5d1880 (#1) node: 1";

    // A negative check passes on a run where nothing happened whether or not it looks in the right
    // place, so the case that proves it is the one where the device DID commission
    it("fails when the device completed a commissioning after the mark", async () => {
        const fixture = new UnpairFixture("chip-local");
        const from = await fixture.markTransition();
        // Deliberately not drained: the helper has to settle the log itself, or it counts a buffer
        // the completion has not reached yet and reports the device idle
        fixture.push(CHIP_COMMISSIONED);

        await expect(
            recordNotCommissioned(fixture.cx, fixture.cx.devices.th, from, "TH2 was not commissioned"),
        ).rejectedWith(CertCheckFailedError);

        expect(fixture.checks.map(check => check.verdict)).deep.equal(["fail"]);
        expect(fixture.checks[0].detail).contains("completed 1 commissioning");
    });

    it("ignores a commissioning the device completed before the mark", async () => {
        const fixture = new UnpairFixture("chip-local");
        fixture.push(CHIP_COMMISSIONED);
        const from = await fixture.markTransition();

        await recordNotCommissioned(fixture.cx, fixture.cx.devices.th, from, "TH2 was not commissioned");

        expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass"]);
    });

    it("reads the matterjs device's own form of the line", async () => {
        const fixture = new UnpairFixture("matterjs");
        const from = await fixture.markTransition();
        fixture.push(MATTERJS_COMMISSIONED);

        await expect(
            recordNotCommissioned(fixture.cx, fixture.cx.devices.th, from, "TH1 was not commissioned again"),
        ).rejectedWith(CertCheckFailedError);

        expect(fixture.checks.map(check => check.verdict)).deep.equal(["fail"]);
    });

    it("counts every commissioning in the window, not just the first", async () => {
        const fixture = new UnpairFixture("chip-local");
        const from = await fixture.markTransition();
        fixture.push(CHIP_COMMISSIONED, CHIP_COMMISSIONED);

        await expect(
            recordNotCommissioned(fixture.cx, fixture.cx.devices.th, from, "TH2 was not commissioned"),
        ).rejectedWith(CertCheckFailedError);

        expect(fixture.checks[0].detail).contains("completed 2 commissioning");
    });
});

describe("recordBackInCommissioningMode", () => {
    it("factory-resets a chip TH and waits for the restarted app's own payload", async () => {
        const fixture = new UnpairFixture("chip-local", {
            backchannel: () => fixture.push(CHIP_SETUP_QR_CODE, CHIP_ADVERTISING_COMMISSIONABLE),
        });
        const probed = new Array<string>();

        await recordBackInCommissioningMode(fixture.cx, {
            what: "TH advertising again",
            probeCommissionable: async (_cx, what) => void probed.push(what),
        });

        expect(fixture.calls).deep.equal(["backchannel"]);
        expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass", "pass"]);
        expect(probed).deep.equal(["TH advertising again"]);
    });

    // A matter.js device returns to commissioning mode when its last fabric goes, so erasing it would
    // restart a TH that needs nothing
    it("does not reset a matterjs TH, and takes its own announcement instead", async () => {
        const fixture = new UnpairFixture("matterjs");
        const probed = new Array<string>();

        // The announcement has to land after the helper's own settled mark, which costs a couple of
        // event-loop turns; the delay is what keeps that ordering out of the scheduler's hands
        const pending = recordBackInCommissioningMode(fixture.cx, {
            what: "TH advertising again",
            probeCommissionable: async (_cx, what) => void probed.push(what),
        });
        setTimeout(() => fixture.push(MATTERJS_ADVERTISING_COMMISSIONABLE), 25);
        await pending;

        expect(fixture.calls).deep.equal([]);
        expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass"]);
        expect(probed).deep.equal(["TH advertising again"]);
    });

    // The probe alone passes off a record cached before the TH was ever commissioned, so the device
    // saying so is what carries the claim — and a TH that never returns must not reach the probe
    it("fails, without probing, when a matterjs TH never announces the advertisement", async () => {
        const fixture = new UnpairFixture("matterjs");
        fixture.close();
        const probed = new Array<string>();

        await expect(
            recordBackInCommissioningMode(fixture.cx, {
                what: "TH advertising again",
                probeCommissionable: async (_cx, what) => void probed.push(what),
            }),
        ).rejectedWith(CertCheckFailedError);

        expect(probed).deep.equal([]);
    });

    it("searches the announcement from the caller's mark, not from its own entry", async () => {
        const fixture = new UnpairFixture("matterjs");
        const before = await fixture.markTransition();
        // A TH that returned to commissioning mode before this helper was entered, which is the
        // ordinary case: the decommission that caused it happened in the caller
        fixture.push(MATTERJS_ADVERTISING_COMMISSIONABLE);
        await fixture.drain();

        await recordBackInCommissioningMode(fixture.cx, {
            since: before,
            probeCommissionable: async () => {},
        });

        expect(fixture.checks.map(check => check.verdict)).deep.equal(["pass"]);
    });

    it("refuses a python-wrapped TH before resetting or probing it", async () => {
        const fixture = new UnpairFixture("python-wrapped");
        const probed = new Array<string>();

        await expect(
            recordBackInCommissioningMode(fixture.cx, {
                what: "TH advertising again",
                probeCommissionable: async (_cx, what) => void probed.push(what),
            }),
        ).rejectedWith(ImplementationError, "python-wrapped");

        expect(fixture.calls).deep.equal([]);
        expect(fixture.checks).deep.equal([]);
        expect(probed).deep.equal([]);
    });

    it("fails, without probing, when the restarted chip TH never prints its payload", async () => {
        const fixture = new UnpairFixture("chip-local", { backchannel: () => fixture.close() });
        const probed = new Array<string>();

        await expect(
            recordBackInCommissioningMode(fixture.cx, {
                what: "TH advertising again",
                probeCommissionable: async (_cx, what) => void probed.push(what),
            }),
        ).rejectedWith(CertCheckFailedError);

        expect(probed).deep.equal([]);
    });
});

describe("recordNotCommissionable and recordUserIntentCommissioningStart", () => {
    const CHIP_NO_WINDOW = "[1.0] [1:1:main] [DIS] Updating services using commissioning mode 0";
    const CHIP_BASIC_WINDOW = "[1.0] [1:1:main] [DIS] Updating services using commissioning mode 1";
    const CHIP_ENHANCED_WINDOW = "[1.0] [1:1:main] [DIS] Updating services using commissioning mode 2";
    const CHIP_PUBLISHED = "[1.0] [1:1:chip] [DIS] mDNS service published: _matterc._udp; instance name: X";
    const MATTERJS_DISABLED =
        "DEBUG Commissioning binford-6100 does not advertise as commissionable: commissioning is disabled";
    const MATTERJS_ADVERTISEMENT =
        "INFO MdnsAdvertisement Publishing kind: commissionable service: mdns:X._matterc._udp";

    /** A TH whose log holds `lines`, then whatever `queue` gets later; `trigger` runs on its user action. */
    function thLogging(
        flavor: DeviceFlavor,
        lines: string[],
        queue = new LineQueue(),
        trigger: (command: BackchannelCommand) => void = () => {},
    ): CertDevice {
        for (const line of lines) {
            queue.push(line);
        }
        return {
            id: "th",
            app: "all-clusters",
            commissioning: { kind: "on-network", passcode: 20202021, discriminator: 3840, qrPairingCode: "" },
            pics: new PicsFile([]),
            async initialize() {},
            async start() {},
            async stop() {},
            async close() {},
            async snapshot() {
                return {};
            },
            async restore() {},
            backchannel: async command => trigger(command),
            flavor,
            log: new LogFollower(queue.follow(), "th"),
            exit: new Promise<DeviceExitInfo>(() => {}),
        };
    }

    const unusedContext = () => contextWith(() => Promise.reject(new InternalError("not used by these tests")));
    const verdicts = (cx: CertStepContext) => checksOf(cx).map(({ verdict }) => verdict);

    it("passes for a matter.js TH that started with commissioning disabled", async () => {
        const cx = unusedContext();

        await recordNotCommissionable(cx, thLogging("matterjs", [MATTERJS_DISABLED]));

        expect(verdicts(cx)).deep.equal(["pass", "pass"]);
    });

    it("fails for a matter.js TH that advertised as commissionable", async () => {
        const cx = unusedContext();

        await expect(recordNotCommissionable(cx, thLogging("matterjs", [MATTERJS_ADVERTISEMENT]))).rejectedWith(
            CertCheckFailedError,
        );
        expect(checksOf(cx)[1]).include({ verdict: "fail", matched: MATTERJS_ADVERTISEMENT });
    });

    it("ignores a synthetic line quoting the pattern, as the harness's step reports in a device log are", async () => {
        const cx = unusedContext();
        const th = thLogging("matterjs", [MATTERJS_DISABLED]);
        th.log.annotate(`0: fail: matched=${MATTERJS_ADVERTISEMENT}`);

        await recordNotCommissionable(cx, th);

        expect(verdicts(cx)).deep.equal(["pass", "pass"]);
    });

    it("passes for a chip TH that started without a window", async () => {
        const cx = unusedContext();

        await recordNotCommissionable(cx, thLogging("chip-local", [CHIP_NO_WINDOW]));

        expect(verdicts(cx)).deep.equal(["pass", "pass"]);
    });

    for (const [mode, line] of [
        ["basic", CHIP_BASIC_WINDOW],
        ["enhanced", CHIP_ENHANCED_WINDOW],
    ]) {
        it(`fails for a chip TH that started with a ${mode} window`, async () => {
            const cx = unusedContext();

            await expect(recordNotCommissionable(cx, thLogging("chip-local", [line]))).rejectedWith(
                CertCheckFailedError,
            );
            expect(verdicts(cx)).deep.equal(["pass", "fail"]);
        });
    }

    it("reads a chip TH's log only once the TH has logged its decision", async () => {
        const cx = unusedContext();
        const queue = new LineQueue();
        const checked = recordNotCommissionable(cx, thLogging("chip-local", [], queue));

        await new Promise(resolve => setTimeout(resolve, 50));
        queue.push(CHIP_BASIC_WINDOW);

        await expect(checked).rejectedWith(CertCheckFailedError);
    });

    it("records a TH flavor without patterns as unverified", async () => {
        const cx = unusedContext();

        await recordNotCommissionable(cx, thLogging("python-wrapped", []));

        expect(verdicts(cx)).deep.equal(["unverified", "unverified"]);
    });

    it("counts only the window the user action opens, not one the TH logged before it", async () => {
        const cx = unusedContext();
        const queue = new LineQueue();
        const sent = new Array<string>();
        const th = thLogging("chip-local", [CHIP_BASIC_WINDOW, CHIP_PUBLISHED], queue, command => {
            sent.push(command.name);
            queue.push(CHIP_BASIC_WINDOW);
            queue.push(CHIP_PUBLISHED);
        });

        await recordUserIntentCommissioningStart(cx, th);

        expect(sent).deep.equal(["userIntentCommissioningStart"]);
        expect(checksOf(cx).map(({ verdict, logLine }) => ({ verdict, logLine }))).deep.equal([
            { verdict: "pass", logLine: 2 },
            { verdict: "pass", logLine: 3 },
        ]);
    });
});
