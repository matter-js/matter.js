/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * This is a simple command line application that demonstrates device control using the controller API of @matter/node:
 * a controller {@link ServerNode} whose commissioned devices are `ClientNode`s in `controller.peers`.  This is the
 * API to use for new controllers.  The legacy `CommissioningController` API of `@project-chip/matter.js` is deprecated
 * and will be removed in matter.js 0.19; see docs/MIGRATION_CONTROLLER_018.md for how to migrate.
 */

import { MatterError, ServerNode } from "@matter/main";
import { OnOffClient } from "@matter/main/behaviors/on-off";

/**
 * A command line error, reported to the user without a stack trace.
 */
class UsageError extends MatterError {}

// Create the controller
const controller = await ServerNode.create(ServerNode.RootEndpointWithoutGroupcast, { id: "controller" });

const [command, ...args] = process.argv.slice(2);

try {
    switch (command) {
        case "commission":
            // Validation
            if (controller.peers.get("device")) {
                die("There is already a device commissioned");
            }
            if (args.length !== 1) {
                die(`Usage: commission <pairingcode>`);
            }
            const [pairingCode] = args;

            // This is the actual commissioning
            await controller.peers.commission({ id: "device", pairingCode });

            break;

        case "toggle":
            {
                // Validation
                const endpointNo = Number.parseInt(args[0]);
                if (args.length !== 1 || !Number.isFinite(endpointNo)) {
                    die(`Usage: toggle <endpoint number>`);
                }
                const node = controller.peers.get("device");
                if (node === undefined) {
                    die("Cannot toggle because there is no commissioned device");
                }

                // A peer must be online before we can interact with it.  Either start the controller ServerNode (its
                // `online` event starts all peers automatically) or start each peer individually as we do here.
                await node.start();

                const endpoint = node.parts.get(endpointNo);
                if (endpoint === undefined) {
                    die(`Cannot toggle because endpoint ${endpointNo} does not exist`);
                }

                // Invocation
                await endpoint.commandsOf(OnOffClient).toggle();
            }

            break;

        case "decommission":
            {
                // Validation
                const node = controller.peers.get("device");
                if (node === undefined) {
                    die("Cannot decommission because there is no commissioned device");
                }

                // decommission() talks to the device to remove our fabric, so the peer must be online first (same
                // as toggle).  Use delete() instead if the device is unreachable, but that leaves it
                // factory-reset-pending.
                await node.start();
                await node.decommission();
            }
            break;

        default:
            die(`Unsupported command ${command ?? "(none)"}.  Supported commands: commission, toggle, decommission`);
    }
} catch (error) {
    if (!(error instanceof UsageError)) {
        throw error;
    }
    console.log(error.message);
    process.exitCode = 1;
} finally {
    // The controller keeps the process running until it is closed
    await controller.close();
}

/**
 * Report a command line error.
 */
function die(message: string): never {
    throw new UsageError(message);
}
