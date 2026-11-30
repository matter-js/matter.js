/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A command received through an OOB channel from the test implementation to the subject.
 */
export type BackchannelCommand =
    | BackchannelCommand.SimulateLongPress
    | BackchannelCommand.SimulateMultiPress
    | BackchannelCommand.SimulateLatchPosition
    | BackchannelCommand.SimulateSwitchIdle
    | BackchannelCommand.OperationalStateChange
    | BackchannelCommand.ModeChange
    | BackchannelCommand.RvcErrors
    | BackchannelCommand.RvcNoParameters
    | BackchannelCommand.RvcRemoveMap
    | BackchannelCommand.RvcAddMap
    | BackchannelCommand.RvcRemoveArea
    | BackchannelCommand.RvcAddArea
    | BackchannelCommand.SetBooleanState
    | BackchannelCommand.SetSimulatedSoilMoisture
    | BackchannelCommand.ZoneTriggered
    | BackchannelCommand.BridgeSimulation
    | BackchannelCommand.SendOnOffToBindings
    | BackchannelCommand.UserIntentCommissioningStart
    | BackchannelCommand.FactoryResetWithAppArgs
    | BackchannelCommand.NoParameters;

export namespace BackchannelCommand {
    export interface Subject {
        backchannel(command?: BackchannelCommand): void | Promise<void>;
    }

    export type SimulateLongPress = {
        name: "simulateLongPress";
        endpointId: number;
        buttonId: number;
        longPressDelayMillis: number;
        longPressDurationMillis: number;

        /**
         * The switch's own FeatureMap. A chip app requires it and simulates the events it implies; a
         * matter.js test device derives them from the switch's own state and ignores it.
         *
         * @see {@link MatterSpecification.v161.Cluster} § 1.13.4
         */
        featureMap: number;
    };

    export type SimulateMultiPress = {
        name: "simulateMultiPress";
        endpointId: number;
        buttonId: number;
        multiPressPressedTimeMillis: number;
        multiPressReleasedTimeMillis: number;
        multiPressNumPresses: number;
        featureMap: number;
        multiPressMax: number;
    };

    export type SimulateSwitchIdle = {
        name: "simulateSwitchIdle";
        endpointId: number;
    };

    export type SimulateLatchPosition = {
        name: "simulateLatchPosition";
        endpointId: number;
        positionId: number;
    };

    export type OperationalStateChange = {
        name: "operationalStateChange";
        device: "Generic" | "Oven";
        operation: "Stop" | "OnFault" | "Start" | "Resume" | "Pause"; // Stop only when Running state
        param: number; // Only with OnFault and is the error state Id
    };

    export type ModeChange = {
        name: "modeChange";
        device: "DishWasher" | "LaundryWasher" | "RvcClean" | "RvcRun";
        type: "Current" | "StartUp" | "On" | "ToggleFailTransition";
        mode?: number | null; // Absent for ToggleFailTransition, null clears StartUp/On
    };

    export type RvcNoParameters = {
        name: "reset" | "chargerFound" | "charged" | "charging" | "docked";
    };

    export type RvcErrors = {
        name: "errorEvent";
        error:
            | "unableToStartOrResume"
            | "unableToCompleteOperation"
            | "commandInvalidInState"
            | "failedToFindChargingDock"
            | "stuck"
            | "dustBinMissing"
            | "dustBinFull"
            | "waterTankEmpty"
            | "waterTankMissing"
            | "waterTankLidOpen"
            | "mopCleaningPadMissing";
    };

    export type RvcRemoveMap = {
        name: "removeMap";
        mapId: number;
    };

    export type RvcAddMap = {
        name: "addMap";
        mapId: number;
        mapName: string;
    };

    export type RvcRemoveArea = {
        name: "removeArea";
        areaId: number;
    };

    export type RvcAddArea = {
        name: "addArea";
        areaId: number;
        mapId: number;
        locationName: string;
    };

    export type SetBooleanState = {
        name: "setBooleanState";
        endpointId: number;
        newState: boolean;
    };

    /**
     * Sets the soil moisture a soil sensor measures, as a percentage. `null` is "no measurement".
     */
    export type SetSimulatedSoilMoisture = {
        name: "setSimulatedSoilMoisture";
        endpointId: number;
        soilMoistureValue: number | null;
    };

    /**
     * Activity a camera detects in a zone.
     */
    export type ZoneTriggered = {
        name: "zoneTriggered";
        zoneId: number;
    };

    /**
     * State a bridge simulates on the devices behind it.
     *
     * Each command names the devices it acts on rather than a count, because chip's `bridge-app`
     * offers no way to choose: one keystroke acts on every light it currently exposes, another on
     * every temperature sensor. `addBridgedLight` and `removeBridgedLight` are **not inverses** —
     * the app adds a second light and removes its first, and each is a no-op once the light it names
     * is already in that state.
     */
    export type BridgeSimulation = {
        name:
            | "toggleBridgedLights"
            | "warmBridgedTemperatureSensors"
            | "renameBridgedLights"
            | "addBridgedLight"
            | "removeBridgedLight";
    };

    /**
     * Asks a binding client to send the OnOff `command` from `endpointId` to the OnOff targets its Binding attribute
     * names — the "DUT is triggered to send" of the TC-BIND cases, standing in for a user pressing the switch.
     *
     * What a subject does beyond sending is its own: the matter.js `light-switch` test app acts on the entries the
     * attribute holds when the command arrives, and fails the command where an entry does not resolve or a send fails.
     *
     * @see {@link MatterSpecification.v161.Core} § 9.6
     */
    export type SendOnOffToBindings = {
        name: "sendOnOffToBindings";
        endpointId: number;
        command: "on" | "off";
    };

    /**
     * The user action a device started with a user-intent commissioning flow waits for: it opens the basic
     * commissioning window, which such a device does not open at boot. chip's all-clusters app takes it on its command pipe
     * when started with `--custom-flow 1`; the matter.js all-clusters test app takes the same argument.
     *
     * @see {@link MatterSpecification.v161.Core} § 5.7.2
     */
    export type UserIntentCommissioningStart = {
        name: "userIntentCommissioningStart";
    };

    /**
     * Factory-reset the device and start it with `appArgs` in place of the arguments its case declared. The arguments
     * the harness adds itself, such as ports, stay. A case that starts the TH with a different certificate set for each
     * of its vectors uses it. Only a chip-local device takes it; the others refuse it as unsupported.
     */
    export type FactoryResetWithAppArgs = {
        name: "factoryResetWithAppArgs";
        appArgs: string[];
    };

    export type NoParameters = {
        name: "factoryReset" | "reboot" | "start" | "stop";
    };
}
