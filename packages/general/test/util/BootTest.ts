/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Diagnostic } from "#log/Diagnostic.js";
import { DiagnosticSource } from "#log/DiagnosticSource.js";
import { LogFormat } from "#log/LogFormat.js";
import { Boot } from "#util/Boot.js";
import { Lifetime } from "#util/Lifetime.js";

describe("Boot", () => {
    const calls = { platform: 0, state: 0 };

    before(() => {
        Boot.init(() => calls.platform++);
        Boot.init(() => calls.state++, "state");
    });

    function callsOf(reboot: () => void) {
        const before = { ...calls };
        reboot();
        return { platform: calls.platform - before.platform, state: calls.state - before.state };
    }

    it("state reboot invokes only state callbacks", () => {
        expect(callsOf(() => Boot.reboot("state"))).deep.equal({ platform: 0, state: 1 });
    });

    it("platform reboot invokes all callbacks", () => {
        expect(callsOf(() => Boot.reboot())).deep.equal({ platform: 1, state: 1 });
    });

    describe("diagnostic sources", () => {
        function occurrences(text: string) {
            return LogFormat.formats.plain([DiagnosticSource]).split(text).length - 1;
        }

        it("shows the timers and lifetimes once after either reboot", () => {
            for (const kind of ["state", "platform"] as const) {
                Lifetime.process.join("before reboot")[Symbol.dispose]();
                Boot.reboot(kind);
                Lifetime.process.join("after reboot")[Symbol.dispose]();

                expect(occurrences("Timers"), kind).equal(1);
                expect(occurrences("Lifetimes"), kind).equal(1);
            }
        });

        it("keeps a source of a longer-lived object on a state reboot", () => {
            const source = Diagnostic.node("🧪", "boot test source", {});
            DiagnosticSource.add(source);
            try {
                Boot.reboot("state");

                expect(occurrences("boot test source")).equal(1);
            } finally {
                DiagnosticSource.delete(source);
            }
        });
    });
});
