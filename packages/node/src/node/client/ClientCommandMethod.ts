/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ClusterBehavior } from "#behavior/cluster/ClusterBehavior.js";
import type { ActionContext } from "#behavior/context/ActionContext.js";
import type { Endpoint } from "#endpoint/Endpoint.js";
import type { ClientNode } from "#node/ClientNode.js";
import { Node } from "#node/Node.js";
import type { CommandModel } from "@matter/model";
import { type ClientInteraction, Invoke, InvokeResult } from "@matter/protocol";

/**
 * Create the command method for a client behavior.
 *
 * The invocation is abandoned when the abort signal of the acting context aborts (see {@link Endpoint.ActOptions}),
 * also while it waits for a sleeping ICD peer to wake.
 */
export function ClientCommandMethod(name: string, commandModel?: CommandModel) {
    const largeMessage = !!commandModel?.effectiveQuality.largeMessage;

    // This is our usual hack to give a function a proper name in stack traces
    const temp = {
        // The actual implementation
        async [name](this: ClusterBehavior, fields?: {}, context?: ActionContext) {
            const node = this.env.get(Node) as ClientNode;

            // ClientGroupInteraction refuses a group invoke that names an endpoint
            const command =
                node.nodeType === "group"
                    ? Invoke.WildcardCommandRequest<any>({ cluster: this.cluster, command: name, fields })
                    : Invoke.ConcreteCommandRequest<any>({
                          endpoint: this.endpoint,
                          cluster: this.cluster,
                          command: name,
                          fields,
                      });

            const invoke = Invoke({ commands: [command] });

            if (largeMessage) {
                invoke.largeMessage = true;
            }

            return InvokeResult.responseOfSingleCommand(
                (node.interaction as ClientInteraction).invoke(invoke, context ?? this.context),
            );
        },
    };

    return temp[name];
}
