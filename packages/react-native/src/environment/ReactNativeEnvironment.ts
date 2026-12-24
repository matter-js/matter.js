/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ReactNativeBle } from "#ble/ReactNativeBle.js";
import { Environment, Network, StorageService, type VariableService } from "@matter/general";
import { Ble } from "@matter/protocol";
import { NetworkReactNative } from "../net/NetworkReactNative.js";
import { ReactNativeWebStorageDriver } from "../storage/ReactNativeWebStorageDriver.js";

/**
 * This is the default environment implementation for React-native:
 *
 * - Uses AsyncStorage for storage
 */
export function ReactNativeEnvironment() {
    const env = new Environment("default");

    loadVariables(env);
    configureStorage(env);
    configureNetwork(env);
    configureBle(env);

    return env;
}

function loadVariables(env: Environment) {
    const vars = env.vars;

    // Install defaults
    vars.addConfigStyle(getDefaults(vars));
}

function configureStorage(env: Environment) {
    const service = env.get(StorageService);
    service.registerDriver(ReactNativeWebStorageDriver);
    service.defaultDriver = "async-storage";
    service.clearOnFirstOpen = env.vars.boolean("storage.clear") ?? false;
}

function configureNetwork(env: Environment) {
    env.set(Network, new NetworkReactNative());
}

function configureBle(env: Environment) {
    env.set(Ble, new ReactNativeBle());
}

export function getDefaults(vars: VariableService) {
    const envName = vars.get("environment", "default");

    return {
        environment: envName,
    };
}
