/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Diagnostic, type Duration, Logger } from "@matter/main";
import { LevelControlServer } from "@matter/main/behaviors/level-control";
import type { LevelControl } from "@matter/main/clusters/level-control";

const logger = Logger.get("TestLevelControlServer");

export class TestLevelControlServer extends LevelControlServer {
    override initialize() {
        logger.info("TestLevelControlServer initialized");
        return super.initialize();
    }

    override moveToLevel(request: LevelControl.MoveToLevelRequest) {
        logger.info(`TestLevelControlServer move level to ${Diagnostic.json(request)}`);
        return super.moveToLevel(request);
    }

    override moveToLevelLogic(
        level: number,
        transitionTime: Duration | null,
        withOnOff: boolean,
        options: LevelControl.Options,
    ) {
        logger.info(`TestLevelControlServer move level to ${level} LOGIC`);
        return super.moveToLevelLogic(level, transitionTime, withOnOff, options);
    }
}
