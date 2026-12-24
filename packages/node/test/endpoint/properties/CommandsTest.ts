/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { OnOffServer } from "#behaviors/on-off";
import { OnOffLightDevice } from "#devices/on-off-light";
import { type Diagnostic, LogDestination, Logger, LogLevel, StorageError } from "@matter/general";
import { MockServerNode } from "@matter/node/testing";
import { StatusResponseError } from "@matter/types";

class FailingOnOffServer extends OnOffServer {
    override on() {
        this.state.onOff = true;
        throw new StatusResponseError("Cannot turn on", 0x87);
    }

    override off() {
        this.state.onOff = false;
        this.context.transaction.addParticipants({
            toString: () => "failing-commit",
            commit1() {
                throw new StorageError("Commit failed");
            },
            commit2() {},
            rollback() {},
        });
    }
}

describe("Commands", () => {
    it("rejects a command that throws instead of throwing at the call", async () => {
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(OnOffLightDevice.with(FailingOnOffServer));

        let result: Promise<unknown> | undefined;
        expect(() => (result = endpoint.commands.onOff.on())).not.throws();
        await expect(result).rejectedWith(StatusResponseError, "Cannot turn on");
        expect(endpoint.state.onOff.onOff).equals(false);

        await node.close();
    });

    it("rejects a command that throws in the caller's transaction instead of throwing at the call", async () => {
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(OnOffLightDevice.with(FailingOnOffServer));

        await node.online({ command: true }, async agent => {
            let result: Promise<unknown> | undefined;
            expect(() => (result = endpoint.commands.onOff.on(undefined, agent.context))).not.throws();
            await expect(result).rejectedWith(StatusResponseError, "Cannot turn on");
        });

        await node.close();
    });

    it("rolls back once where the commit after a command fails", async () => {
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(OnOffLightDevice.with(FailingOnOffServer));

        const problems = new Array<string>();
        Logger.destinations.capture = LogDestination({
            add(message: Diagnostic.Message) {
                if (message.level >= LogLevel.WARN) {
                    problems.push(message.values.map(String).join(" "));
                }
            },
        });

        try {
            await expect(endpoint.commands.onOff.off()).rejectedWith(StorageError, "Commit failed");
        } finally {
            delete Logger.destinations.capture;
        }

        expect(problems.filter(problem => problem.includes("Secondary error"))).deep.equals([]);
        expect(problems.filter(problem => problem.includes("outside"))).deep.equals([]);

        await node.close();
    });
});
