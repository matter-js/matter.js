/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Endpoint } from "@matter/main";
import { KeypadInputServer } from "@matter/main/behaviors/keypad-input";
import { MediaPlaybackServer } from "@matter/main/behaviors/media-playback";
import { OnOffServer } from "@matter/main/behaviors/on-off";
import { KeypadInput } from "@matter/main/clusters/keypad-input";
import { MediaPlayback } from "@matter/main/clusters/media-playback";
import { BasicVideoPlayerDevice } from "@matter/main/devices/basic-video-player";
import type { EndpointNumber } from "@matter/main/types";
import { registerDeviceType } from "./DeviceTypeRegistry.js";

/**
 * Playback that follows OnOff as chip's all-devices `basic-video-player` does (`SimulatedBasicVideoPlayer`).
 *
 * ```
 * CurrentState | Play    | Pause  | Stop       | OnOff set to false
 * -------------+---------+--------+------------+-------------------
 * NotPlaying   | Playing | Paused |            |
 * Playing      |         | Paused | NotPlaying | NotPlaying
 * Paused       | Playing |        | NotPlaying | NotPlaying
 * ```
 *
 * A blank cell keeps the state, and the command still answers Success. Play, Pause and Stop answer
 * InvalidStateForCommand while OnOff is false.
 */
class VideoPlayerMediaPlaybackServer extends MediaPlaybackServer {
    override async initialize() {
        await super.initialize?.();
        const onOff = await this.agent.load(OnOffServer);
        this.reactTo(onOff.events.onOff$Changed, this.#reactToOnOff);
    }

    #reactToOnOff(on: boolean) {
        if (!on) {
            this.state.currentState = MediaPlayback.PlaybackState.NotPlaying;
        }
    }

    override play() {
        return this.#enter(MediaPlayback.PlaybackState.Playing);
    }

    override pause() {
        return this.#enter(MediaPlayback.PlaybackState.Paused);
    }

    override stop() {
        return this.#enter(MediaPlayback.PlaybackState.NotPlaying);
    }

    #enter(state: MediaPlayback.PlaybackState): MediaPlayback.PlaybackResponse {
        if (!this.agent.get(OnOffServer).state.onOff) {
            return { status: MediaPlayback.Status.InvalidStateForCommand };
        }
        this.state.currentState = state;
        return { status: MediaPlayback.Status.Success };
    }
}

const PLAYBACK_KEYS = new Map<
    KeypadInput.CecKeyCode,
    (player: VideoPlayerMediaPlaybackServer) => MediaPlayback.PlaybackResponse
>([
    [KeypadInput.CecKeyCode.Play, player => player.play()],
    [KeypadInput.CecKeyCode.Pause, player => player.pause()],
    [KeypadInput.CecKeyCode.Stop, player => player.stop()],
]);

/** The keys chip's `basic-video-player` accepts besides {@link PLAYBACK_KEYS}; every other key is unsupported. */
const OTHER_KEYS = new Set([
    KeypadInput.CecKeyCode.Select,
    KeypadInput.CecKeyCode.Up,
    KeypadInput.CecKeyCode.Down,
    KeypadInput.CecKeyCode.Left,
    KeypadInput.CecKeyCode.Right,
    KeypadInput.CecKeyCode.RootMenu,
    KeypadInput.CecKeyCode.SetupMenu,
    KeypadInput.CecKeyCode.ContentsMenu,
    KeypadInput.CecKeyCode.Exit,
    KeypadInput.CecKeyCode.Number0OrNumber10,
    KeypadInput.CecKeyCode.Numbers1,
    KeypadInput.CecKeyCode.Numbers2,
    KeypadInput.CecKeyCode.Numbers3,
    KeypadInput.CecKeyCode.Numbers4,
    KeypadInput.CecKeyCode.Numbers5,
    KeypadInput.CecKeyCode.Numbers6,
    KeypadInput.CecKeyCode.Numbers7,
    KeypadInput.CecKeyCode.Numbers8,
    KeypadInput.CecKeyCode.Numbers9,
    KeypadInput.CecKeyCode.Backward,
]);

/**
 * Keys as chip's `basic-video-player` handles them: Play, Pause and Stop act as the playback commands, and every key
 * answers InvalidKeyInCurrentState while OnOff is false.
 */
class VideoPlayerKeypadInputServer extends KeypadInputServer.with("NavigationKeyCodes", "LocationKeys", "NumberKeys") {
    override sendKey({ keyCode }: KeypadInput.SendKeyRequest): KeypadInput.SendKeyResponse {
        const playback = PLAYBACK_KEYS.get(keyCode);
        if (playback === undefined && !OTHER_KEYS.has(keyCode)) {
            return { status: KeypadInput.Status.UnsupportedKey };
        }
        if (!this.agent.get(OnOffServer).state.onOff) {
            return { status: KeypadInput.Status.InvalidKeyInCurrentState };
        }
        playback?.(this.agent.get(VideoPlayerMediaPlaybackServer));
        return { status: KeypadInput.Status.Success };
    }
}

const BasicVideoPlayer = BasicVideoPlayerDevice.with(
    OnOffServer,
    VideoPlayerMediaPlaybackServer,
    VideoPlayerKeypadInputServer,
);

registerDeviceType({
    name: "basic-video-player",
    async create(parent: Endpoint, endpoint: EndpointNumber) {
        const ep = new Endpoint(BasicVideoPlayer, {
            number: endpoint,
            onOff: { onOff: true },
            mediaPlayback: { currentState: MediaPlayback.PlaybackState.NotPlaying },
        });
        await parent.add(ep);
        return { endpoint: ep };
    },
});
