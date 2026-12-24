/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Endpoint, ServerNode } from "@matter/main";
import { KeypadInputServer } from "@matter/main/behaviors/keypad-input";
import { MediaPlaybackServer } from "@matter/main/behaviors/media-playback";
import { OnOffServer } from "@matter/main/behaviors/on-off";
import { KeypadInput } from "@matter/main/clusters/keypad-input";
import { MediaPlayback } from "@matter/main/clusters/media-playback";
import { AllDevicesTestInstance } from "../../src/AllDevicesTestInstance.js";

const { PlaybackState } = MediaPlayback;
const { CecKeyCode } = KeypadInput;

async function withPlayer(test: (player: Endpoint) => Promise<void>) {
    const node: ServerNode = await new AllDevicesTestInstance({
        commandPipeFactory: async () => {},
        appArgs: ["--device", "basic-video-player"],
    }).setupServer();
    try {
        const [player] = node.parts;
        await test(player);
    } finally {
        await node.close();
    }
}

function playback(player: Endpoint, command: "play" | "pause" | "stop") {
    return player.act(agent => agent.get(MediaPlaybackServer)[command]());
}

function sendKey(player: Endpoint, keyCode: KeypadInput.CecKeyCode) {
    return player.act(agent => agent.get(KeypadInputServer).sendKey({ keyCode }));
}

function setOnOff(player: Endpoint, on: boolean) {
    return player.act(agent => (on ? agent.get(OnOffServer).on() : agent.get(OnOffServer).off()));
}

function currentState(player: Endpoint) {
    return player.stateOf(MediaPlaybackServer).currentState;
}

describe("AllDevicesTestInstance basic-video-player", () => {
    it("moves CurrentState with Play, Pause and Stop while on", async () => {
        await withPlayer(async player => {
            expect(player.stateOf(OnOffServer).onOff).equals(true);
            expect(currentState(player)).equals(PlaybackState.NotPlaying);

            expect(await playback(player, "pause")).deep.equals({ status: MediaPlayback.Status.Success });
            expect(currentState(player)).equals(PlaybackState.Paused);
            expect(await playback(player, "play")).deep.equals({ status: MediaPlayback.Status.Success });
            expect(currentState(player)).equals(PlaybackState.Playing);
            expect(await playback(player, "stop")).deep.equals({ status: MediaPlayback.Status.Success });
            expect(currentState(player)).equals(PlaybackState.NotPlaying);
        });
    });

    it("stops playback when OnOff turns off and refuses playback commands while off", async () => {
        await withPlayer(async player => {
            await playback(player, "play");
            await setOnOff(player, false);
            expect(currentState(player)).equals(PlaybackState.NotPlaying);

            expect(await playback(player, "play")).deep.equals({
                status: MediaPlayback.Status.InvalidStateForCommand,
            });
            expect(currentState(player)).equals(PlaybackState.NotPlaying);
        });
    });

    it("handles keys as CHIP's simulated player does", async () => {
        await withPlayer(async player => {
            expect(await sendKey(player, CecKeyCode.Play)).deep.equals({ status: KeypadInput.Status.Success });
            expect(currentState(player)).equals(PlaybackState.Playing);
            expect(await sendKey(player, CecKeyCode.Select)).deep.equals({ status: KeypadInput.Status.Success });
            expect(await sendKey(player, CecKeyCode.Dot)).deep.equals({ status: KeypadInput.Status.UnsupportedKey });

            await setOnOff(player, false);
            expect(await sendKey(player, CecKeyCode.Select)).deep.equals({
                status: KeypadInput.Status.InvalidKeyInCurrentState,
            });
            expect(await sendKey(player, CecKeyCode.Pause)).deep.equals({
                status: KeypadInput.Status.InvalidKeyInCurrentState,
            });
            expect(currentState(player)).equals(PlaybackState.NotPlaying);
            expect(await sendKey(player, CecKeyCode.Dot)).deep.equals({ status: KeypadInput.Status.UnsupportedKey });

            await setOnOff(player, true);
            expect(await sendKey(player, CecKeyCode.Pause)).deep.equals({ status: KeypadInput.Status.Success });
            expect(currentState(player)).equals(PlaybackState.Paused);
        });
    });
});
