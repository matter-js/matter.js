#!/usr/bin/env node
/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ImplementationError, LogDestination, LogFormat, Logger, LogLevel, NotImplementedError } from "@matter/general";
import { Environment, MaybePromise, type Storage } from "@matter/main";
import { ValidationError } from "@matter/main/types";
import { type BackchannelCommand, CommandPipe, type PicsFile } from "@matter/testing";
import { openSync, writeSync } from "node:fs";
import { rm } from "node:fs/promises";
import { format } from "node:util";
import { NamedPipeCommandHandler } from "./NamedPipeCommandHandler.js";
import { StorageBackendAsyncJsonFile } from "./storage/StorageBackendAsyncJsonFile.js";

const logger = Logger.get("GenericTestApp");

// Certification checks read message payloads and secret field values from the log of this process
Logger.logPayloads = true;
Logger.redactSecrets = false;

// TODO - the get*Parameter calls are deprecated along with matter-node.js so copied here temporarily.  Replace with
// yargs ?
const commandArguments = process.argv.slice(2);

export function getParameter(name: string) {
    let markerIndex = commandArguments.indexOf(`-${name}`);
    if (markerIndex === -1) markerIndex = commandArguments.indexOf(`--${name}`);
    if (markerIndex === -1 || markerIndex + 1 === commandArguments.length) return undefined;
    return commandArguments[markerIndex + 1];
}

export function hasParameter(name: string) {
    let markerIncluded = commandArguments.includes(`-${name}`);
    if (!markerIncluded) markerIncluded = commandArguments.includes(`--${name}`);
    return markerIncluded;
}

/** Writes a line to the file of `--logfile`, if set. */
let writeToLogFile: ((text: string) => void) | undefined;

/**
 * Writes the log also to the file the `--logfile` parameter names, at debug level and in plain format, appending to an
 * existing file.  The writes are synchronous, so the lines logged right before the process exits reach the file.  Only
 * the owner may read a new file, as it contains secret values.  After a failed write the file is no longer written.
 */
function logToFileIfRequested() {
    const logFile = getParameter("logfile");
    if (logFile === undefined) {
        return;
    }
    const file = openSync(logFile, "a", 0o600);
    let failed = false;
    writeToLogFile = text => {
        if (failed) {
            return;
        }
        try {
            writeSync(file, `${text}\n`);
        } catch (error) {
            // A full disk must not abort the test app, which also writes here outside the Logger
            failed = true;
            console.error(`Stopped writing to log file ${logFile}:`, error);
        }
    };
    Logger.destinations.file = LogDestination({
        write: writeToLogFile,
        level: LogLevel.DEBUG,
        format: LogFormat("plain"),
    });
}

logToFileIfRequested();

export function getIntParameter(name: string) {
    const value = getParameter(name);
    if (value === undefined) return undefined;
    const intValue = parseInt(value, 10);
    if (isNaN(intValue)) throw new ValidationError(`Invalid value for parameter ${name}: ${value} is not a number`);
    return intValue;
}

export function getParameters(name: string): string[] {
    const result = new Array<string>();
    for (let i = 0; i < commandArguments.length; i++) {
        const arg = commandArguments[i];
        if (arg === `-${name}` || arg === `--${name}`) {
            if (i + 1 >= commandArguments.length) {
                throw new ValidationError(`Missing value for parameter ${name}`);
            }
            result.push(commandArguments[i + 1]);
            i++;
        }
    }
    return result;
}

const allocatedIds = new Set<string>();

export abstract class TestInstance {
    static id = "test-node";
    #id: string;
    #config: TestInstanceConfig;

    get id() {
        return this.#id;
    }

    get storage(): Storage | undefined {
        return this.#config.storage;
    }

    set storage(storage: Storage) {
        this.#config.storage = storage;
    }

    get config() {
        return this.#config;
    }

    get baseAppName() {
        return this.constructor.name.replace(/TestInstance(?:Legacy)?/, "");
    }

    get appName() {
        if (this.constructor.name.endsWith("Legacy")) {
            return `${this.baseAppName}-Legacy`;
        }
        return this.baseAppName;
    }

    constructor(config: TestInstanceConfig) {
        this.#config = config;
        this.#id = (this.constructor as { (): unknown; id: string }).id;
        if (config.domain !== undefined) {
            this.#id = `${this.#id}-${config.domain}`;
        }
        let nextId = 1;
        while (allocatedIds.has(this.#id)) {
            const qualifiedId = `${this.#id}-${nextId++}`;
            if (!allocatedIds.has(qualifiedId)) {
                this.#id = qualifiedId;
                break;
            }
        }
        allocatedIds.add(this.#id);
    }

    abstract initialize(): Promise<void>;
    abstract start(): Promise<void>;
    abstract stop(): Promise<void>;
    abstract close(): Promise<void>;
}

export abstract class DeviceTestInstance extends TestInstance {
    #commandPipe?: CommandPipe;
    #commandPipeFactory: (app: DeviceTestInstance, name: string) => Promise<void | CommandPipe>;

    constructor(config: DeviceTestInstanceConfig) {
        super(config);
        this.#commandPipeFactory = config.commandPipeFactory;
    }

    async activateCommandPipe(name: string) {
        if (this.#commandPipe === undefined) {
            if (this.#commandPipeFactory === undefined) {
                throw new ImplementationError(`Cannot instantiate ${this.appName} without command pipe factory`);
            }
            const pipe = await this.#commandPipeFactory(this, name);
            if (pipe) {
                this.#commandPipe = pipe;
            }
        }
    }

    async stop(): Promise<void> {
        const pipe = this.#commandPipe;
        this.#commandPipe = undefined;
        await pipe?.close();
    }

    async backchannel(command: BackchannelCommand) {
        throw new NotImplementedError(`Backchannel ${command.name}: ${JSON.stringify(command)}`);
    }
}

/**
 * Output that bypasses the {@link Logger}, because the test harness reads it from the console.  It is mirrored into the
 * file of `--logfile`.
 */
export namespace log {
    export function directive(...args: unknown[]) {
        console.log(...args);
        writeToLogFile?.(format(...args));
    }

    export function error(...args: unknown[]) {
        console.log(args);
        writeToLogFile?.(format(...args));
    }
}

export interface TestInstanceConfig {
    storage?: Storage;
    discriminator?: number;
    passcode?: number;

    /**
     * Operational port. Defaults to Matter's 5540; a run with more than one instance in the same
     * process gives each its own, since they would otherwise contend for it.
     */
    port?: number;
    domain?: string;
}

export interface DeviceTestInstanceConfig extends TestInstanceConfig {
    /**
     * Initializes a {@link CommandPipe} for the application.
     *
     * This function may optionally return the pipe object.  When running tests locally using GenericTestApp this is
     * necessary to close the pipe.  When running containerized this is unnecessary as the test harness manages pipes.
     */
    commandPipeFactory: (app: DeviceTestInstance, name: string) => Promise<void | CommandPipe>;

    /**
     * Per-run CLI-style app arguments forwarded by the chip test framework. Subjects that accept runtime configuration
     * (e.g. AllDevicesTestApp's --device list) read this in their setupServer(). Standalone CLI invocations rely on
     * process.argv as a fallback.
     */
    appArgs?: string[];
}

export interface DeviceTestInstanceConstructor<T extends DeviceTestInstance = DeviceTestInstance> {
    new (config: DeviceTestInstanceConfig): T;
    pics?: PicsFile;
}

/**
 * Enables every forward Matter feature for the whole test app process, because the test apps run against CHIP master,
 * which is on the next Matter line.  Must run before the test instance initializes its nodes.
 */
function enableForwardMatterFeatures() {
    // Importing @matter/testing installs the MockForwardFeatures global; the handle stays open for the process lifetime
    MockForwardFeatures.enableAll();
}

export async function startDeviceTestApp(
    testInstanceClass: DeviceTestInstanceConstructor,
    storageType: typeof StorageBackendAsyncJsonFile = StorageBackendAsyncJsonFile,
) {
    const storageName = `/tmp/chip_${getParameter("KVS") ?? "kvs"}`;

    if (hasParameter("factoryreset")) {
        await rm(storageName, { recursive: true, force: true });
    }

    const storage = new storageType(storageName);

    const testInstance = new testInstanceClass({
        storage,
        commandPipeFactory: async (app: DeviceTestInstance, name: string) => {
            const pipe = new NamedPipeCommandHandler(
                {
                    backchannel(command: BackchannelCommand): void | Promise<void> {
                        return app.backchannel(command);
                    },
                },
                CommandPipe.filenameFor(name),
            );

            await pipe.initialize();

            return pipe;
        },
        discriminator: getIntParameter("discriminator"),
        passcode: getIntParameter("passcode"),
    });

    await startTestApp(testInstance);
}

export async function startTestApp(testInstance: TestInstance) {
    enableForwardMatterFeatures();
    await testInstance.initialize();
    await testInstance.start();

    logger.info(`Waiting for tests`);

    function exitHandler(signal: string) {
        logger.info(`Closing test instance because of ${signal} ...`);

        // Trigger storing current data because later it could be too late and testrunner already did things
        if (testInstance.storage instanceof StorageBackendAsyncJsonFile && testInstance.storage.initialized) {
            testInstance.storage.flush().catch(error => logger.info(error.stack));
        }

        testInstance
            .stop()
            .then(() => {
                const runtime = Environment.default.runtime;
                runtime.cancel();
                runtime.inactive
                    .then(() => {
                        MaybePromise.then(
                            testInstance.storage?.initialized && testInstance.storage?.close(),
                            () => {
                                logger.info(`Test instance successfully closed.`);
                                process.exit(0);
                            },
                            error => {
                                logger.info(error.stack);
                                process.exit(1);
                            },
                        );
                    })
                    .catch(error => {
                        logger.info(error.stack);
                        process.exit(1);
                    });
            })
            .catch(error => {
                logger.info(error.stack);
                process.exit(1);
            });
    }

    process.on("SIGTERM", () => exitHandler("SIGTERM"));
    process.on("SIGINT", () => exitHandler("SIGINT"));

    process.on("exit", code => logger.info(`Exit Test instance with code ${code}`));
}
