/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

// TODO Bring together/Sync with BehaviorServerTest

import { AdministratorCommissioningServer } from "#behaviors/administrator-commissioning";
import { OnOffServer } from "#behaviors/on-off";
import { WiFiNetworkDiagnosticsServer } from "#behaviors/wi-fi-network-diagnostics";
import { OnOffLightDevice } from "#devices/on-off-light";
import { Endpoint } from "#endpoint/Endpoint.js";
import { InteractionServer } from "#node/server/InteractionServer.js";
import {
    Bytes,
    createPromise,
    type Diagnostic,
    LogDestination,
    LogFormat,
    Logger,
    MatterFlowError,
    Observable,
} from "@matter/general";
import { Specification } from "@matter/model";
import { interaction, MockServerNode } from "@matter/node/testing";
import {
    type BaseDataReport,
    type DataReportPayload,
    type DataReportPayloadIterator,
    ExchangeManager,
    type GroupMessageAuthenticatedInfo,
    GroupSession,
    InteractionServerMessenger,
    type InvokeRequest,
    type InvokeResponse,
    type InvokeResponseForSend,
    MessageCounter,
    MessageType,
    type ReadRequest,
    SessionManager,
    type SubscribeRequest,
    type WriteRequest,
    type WriteResponse,
} from "@matter/protocol";
import {
    AttributeId,
    ClusterId,
    CommandId,
    EndpointNumber,
    EventId,
    EventNumber,
    FabricIndex,
    INTERACTION_PROTOCOL_ID,
    GroupId,
    NodeId,
    Status,
    StatusResponseError,
    TlvArray,
    TlvClusterId,
    TlvFabricIndex,
    TlvField,
    TlvInvokeResponseData,
    TlvNoArguments,
    TlvNullable,
    TlvObject,
    TlvOfModel,
    TlvOptionalField,
    TlvStatusResponse,
    TlvString,
    TlvUInt16,
    TlvUInt8,
    TlvVendorId,
    type TypeFromPartialBitSchema,
    VendorId,
    type WildcardPathFlagsBitmap,
} from "@matter/types";
import { AccessControl } from "@matter/types/clusters/access-control";
import { AdministratorCommissioning } from "@matter/types/clusters/administrator-commissioning";
import { BasicInformation } from "@matter/types/clusters/basic-information";
import { GeneralCommissioning } from "@matter/types/clusters/general-commissioning";
import { GeneralDiagnostics } from "@matter/types/clusters/general-diagnostics";
import { Groupcast } from "@matter/types/clusters/groupcast";
import { createDummyMessageExchange } from "./InteractionTestUtils.js";

const TlvStartUpEvent = TlvOfModel(BasicInformation.events.startUp);
const TlvBootReasonEvent = TlvOfModel(GeneralDiagnostics.events.bootReason);
const TlvOpenBasicCommissioningWindowRequest = TlvOfModel(
    AdministratorCommissioning.commands.openBasicCommissioningWindow,
);
const TlvArmFailSafeRequest = TlvOfModel(GeneralCommissioning.commands.armFailSafe);

// OnOff.on (cluster 6, command 1) returns only a success CommandStatusIB.
const INVOKE_ON_OFF_SUPPRESSED: InvokeRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: true,
    timedRequest: false,
    invokeRequests: [
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(6), commandId: CommandId(1) },
            commandFields: TlvNoArguments.encodeTlv(undefined),
        },
    ],
};

// A suppressed batch of OnOff.on, which returns only a status, and GeneralCommissioning.armFailSafe, which returns an
// ArmFailSafeResponse CommandDataIB.
const INVOKE_STATUS_AND_DATA_SUPPRESSED: InvokeRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: true,
    timedRequest: false,
    invokeRequests: [
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(6), commandId: CommandId(1) },
            commandFields: TlvNoArguments.encodeTlv(undefined),
            commandRef: 0,
        },
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x30), commandId: CommandId(0) },
            commandFields: TlvArmFailSafeRequest.encodeTlv({ expiryLengthSeconds: 60, breadcrumb: 2 }),
            commandRef: 1,
        },
    ],
};

/**
 * Helper to decode pre-encoded InvokeResponseForSend back to InvokeResponse for test comparison.
 */
function decodeInvokeResponse(response: InvokeResponseForSend): InvokeResponse {
    return {
        ...response,
        invokeResponses: response.invokeResponses.map(encoded => TlvInvokeResponseData.decodeTlv(encoded)),
    };
}

/**
 * Creates a mock messenger that captures the invoke response for testing.
 */
function createMockInvokeMessenger(): {
    messenger: InteractionServerMessenger;
    getResponse: () => InvokeResponseForSend | undefined;
    getChunks: () => InvokeResponseForSend[];
} {
    let capturedResponse: InvokeResponseForSend | undefined;
    const chunks: InvokeResponseForSend[] = [];
    return {
        messenger: {
            sendStatus: () => {},
            sendDataReport: async () => {},
            send: async () => {},
            close: async () => {},
            sendWriteResponse: async () => {},
            readNextWriteRequest: async () => {
                throw new Error("No more chunks expected");
            },
            sendInvokeResponseChunk: async (response: InvokeResponseForSend) => {
                chunks.push(response);
                return true;
            },
            sendInvokeResponse: async (response: InvokeResponseForSend) => {
                capturedResponse = response;
            },
        } as unknown as InteractionServerMessenger,
        getResponse: () => capturedResponse,
        getChunks: () => chunks,
    };
}

/**
 * Creates a mock messenger for write testing.
 */
function createMockWriteMessenger(nextChunks = new Array<WriteRequest>()): {
    messenger: InteractionServerMessenger;
    getResponse: () => WriteResponse | undefined;
} {
    let capturedResponse: WriteResponse | undefined;
    return {
        messenger: {
            sendStatus: () => {},
            sendDataReport: async () => {},
            send: async () => {},
            close: async () => {},
            sendWriteResponse: async (response: WriteResponse) => {
                capturedResponse = response;
            },
            readNextWriteRequest: async () => {
                const writeRequest = nextChunks.shift();
                if (writeRequest === undefined) {
                    throw new Error("No more chunks expected");
                }
                return { writeRequest };
            },
            sendInvokeResponseChunk: async () => true,
            sendInvokeResponse: async () => {},
        } as unknown as InteractionServerMessenger,
        getResponse: () => capturedResponse,
    };
}

const READ_REQUEST: ReadRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    isFabricFiltered: true,
    attributeRequests: [
        { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(2) },
        { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(4) },
        { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(400) }, // unsupported attribute
        { endpointId: EndpointNumber(0), clusterId: ClusterId(0x99), attributeId: AttributeId(4) }, // unsupported cluster
        { endpointId: EndpointNumber(1), clusterId: ClusterId(0x28), attributeId: AttributeId(1) }, // unsupported endpoint
        { endpointId: undefined, clusterId: ClusterId(0x28), attributeId: AttributeId(3) },
        { endpointId: undefined, clusterId: ClusterId(0x99), attributeId: AttributeId(3) }, // ignore
        { endpointId: EndpointNumber(0), clusterId: ClusterId(0x1d), attributeId: AttributeId(1) },
    ],
    eventRequests: [
        { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), eventId: EventId(0) }, // existing event
        { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), eventId: EventId(254) }, // unsupported event
        { endpointId: EndpointNumber(0), clusterId: ClusterId(0x99), eventId: EventId(4) }, // unsupported cluster
        { endpointId: EndpointNumber(1), clusterId: ClusterId(0x28), eventId: EventId(1) }, // unsupported endpoint
    ],
};

const READ_REQUEST_WITH_UNUSED_FILTER: ReadRequest = {
    ...READ_REQUEST,
    dataVersionFilters: [{ path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28) }, dataVersion: 0 }],
    eventFilters: [{ eventMin: 0 }],
};

const READ_REQUEST_WITH_FILTER: ReadRequest = {
    ...READ_REQUEST,
    dataVersionFilters: [
        { path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28) }, dataVersion: 0x80808081 },
    ],

    eventFilters: [{ eventMin: 2 }],
};

const READ_REQUEST_WILDCARD_EVENTS: ReadRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    isFabricFiltered: true,
    eventRequests: [{ endpointId: EndpointNumber(0), isUrgent: true }],
};

const READ_REQUEST_WILDCARD_EVENTS_WITH_FILTER: ReadRequest = {
    ...READ_REQUEST_WILDCARD_EVENTS,
    eventFilters: [{ eventMin: 3 }],
};

const READ_RESPONSE: DataReportPayload = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: true,
    attributeReportsPayload: [
        {
            hasFabricSensitiveData: false,
            attributeStatus: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(400) },
                status: { status: 134 },
            },
        },
        {
            hasFabricSensitiveData: false,
            attributeStatus: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x99), attributeId: AttributeId(4) },
                status: { status: 195 },
            },
        },
        {
            hasFabricSensitiveData: false,
            attributeStatus: {
                path: { endpointId: EndpointNumber(1), clusterId: ClusterId(0x28), attributeId: AttributeId(1) },
                status: { status: 127 },
            },
        },
        {
            hasFabricSensitiveData: true,
            attributeData: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(2) },
                tlv: TlvVendorId,
                payload: 1,
                dataVersion: 0x80808081,
            },
        },
        {
            hasFabricSensitiveData: true,
            attributeData: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(4) },
                tlv: TlvUInt16,
                payload: 2,
                dataVersion: 0x80808081,
            },
        },

        {
            hasFabricSensitiveData: true,
            attributeData: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(3) },
                tlv: TlvString.bound({ maxLength: 32 }),
                payload: "product",
                dataVersion: 0x80808081,
            },
        },
        {
            hasFabricSensitiveData: true,
            attributeData: {
                path: {
                    endpointId: EndpointNumber(0),
                    clusterId: ClusterId(0x1d),
                    attributeId: AttributeId(1),
                },
                tlv: TlvArray(TlvClusterId),
                payload: [
                    ClusterId(31),
                    ClusterId(40),
                    ClusterId(48),
                    ClusterId(51),
                    ClusterId(60),
                    ClusterId(62),
                    ClusterId(63),
                    ClusterId(101),
                    ClusterId(29),
                ],
                dataVersion: 0x80808081,
            },
        },
    ],
    eventReportsPayload: [
        {
            hasFabricSensitiveData: false,
            eventStatus: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), eventId: EventId(254) },
                status: { status: 199 },
            },
        },
        {
            hasFabricSensitiveData: false,
            eventStatus: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x99), eventId: EventId(4) },
                status: { status: 195 },
            },
        },
        {
            hasFabricSensitiveData: false,
            eventStatus: {
                path: { endpointId: EndpointNumber(1), clusterId: ClusterId(0x28), eventId: EventId(1) },
                status: { status: 127 },
            },
        },
        {
            hasFabricSensitiveData: true,
            eventData: {
                path: {
                    endpointId: EndpointNumber(0),
                    clusterId: ClusterId(0x28),
                    eventId: EventId(0),
                },
                tlv: TlvStartUpEvent,
                payload: {
                    softwareVersion: 1,
                },
                eventNumber: EventNumber(1),
                priority: 2,
                epochTimestamp: MockTime.epoch.getTime(),
            },
        },
        {
            hasFabricSensitiveData: true,
            eventData: {
                path: {
                    endpointId: EndpointNumber(0),
                    clusterId: ClusterId(0x28),
                    eventId: EventId(0),
                },
                tlv: TlvStartUpEvent,
                payload: {
                    softwareVersion: 2,
                },
                eventNumber: EventNumber(3),
                priority: 2,
                epochTimestamp: MockTime.epoch.getTime(),
            },
        },
    ],
};

const READ_RESPONSE_WITH_FILTER: DataReportPayload = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: true,
    attributeReportsPayload: [
        {
            hasFabricSensitiveData: false,
            attributeStatus: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(400) },
                status: { status: 134 },
            },
        },
        {
            hasFabricSensitiveData: false,
            attributeStatus: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x99), attributeId: AttributeId(4) },
                status: { status: 195 },
            },
        },
        {
            hasFabricSensitiveData: false,
            attributeStatus: {
                path: { endpointId: EndpointNumber(1), clusterId: ClusterId(0x28), attributeId: AttributeId(1) },
                status: { status: 127 },
            },
        },
        {
            hasFabricSensitiveData: true,
            attributeData: {
                path: {
                    endpointId: EndpointNumber(0),
                    clusterId: ClusterId(0x1d),
                    attributeId: AttributeId(1),
                },
                tlv: TlvArray(TlvClusterId),
                payload: [
                    ClusterId(31),
                    ClusterId(40),
                    ClusterId(48),
                    ClusterId(51),
                    ClusterId(60),
                    ClusterId(62),
                    ClusterId(63),
                    ClusterId(101),
                    ClusterId(29),
                ],
                dataVersion: 0x80808081,
            },
        },
    ],
    eventReportsPayload: [
        {
            hasFabricSensitiveData: false,
            eventStatus: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), eventId: EventId(254) },
                status: { status: 199 },
            },
        },
        {
            hasFabricSensitiveData: false,
            eventStatus: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x99), eventId: EventId(4) },
                status: { status: 195 },
            },
        },
        {
            hasFabricSensitiveData: false,
            eventStatus: {
                path: { endpointId: EndpointNumber(1), clusterId: ClusterId(0x28), eventId: EventId(1) },
                status: { status: 127 },
            },
        },
        {
            hasFabricSensitiveData: true,
            eventData: {
                path: {
                    endpointId: EndpointNumber(0),
                    clusterId: ClusterId(0x28),
                    eventId: EventId(0),
                },
                tlv: TlvStartUpEvent,
                payload: {
                    softwareVersion: 2,
                },
                eventNumber: EventNumber(3),
                priority: 2,
                epochTimestamp: MockTime.epoch.getTime(),
            },
        },
    ],
};

const READ_RESPONSE_WILDCARD_EVENTS: DataReportPayload = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: true,
    eventReportsPayload: [
        {
            eventData: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(40), eventId: EventId(0) },
                eventNumber: EventNumber(1),
                priority: 2,
                epochTimestamp: MockTime.epoch.getTime(),
                payload: { softwareVersion: 1 },
                tlv: TlvStartUpEvent,
            },
            hasFabricSensitiveData: true,
        },
        {
            eventData: {
                path: { endpointId: EndpointNumber(0), clusterId: ClusterId(51), eventId: EventId(3) },
                eventNumber: EventNumber(2),
                priority: 2,
                epochTimestamp: MockTime.epoch.getTime(),
                payload: { bootReason: 0 },
                tlv: TlvBootReasonEvent,
            },
            hasFabricSensitiveData: true,
        },
        {
            eventData: {
                path: {
                    endpointId: EndpointNumber(0),
                    clusterId: ClusterId(40),
                    eventId: EventId(0),
                },
                eventNumber: EventNumber(3),
                priority: 2,
                epochTimestamp: MockTime.epoch.getTime(),
                payload: { softwareVersion: 2 },
                tlv: TlvStartUpEvent,
            },
            hasFabricSensitiveData: true,
        },
    ],
};

const READ_RESPONSE_WILDCARD_EVENTS_WITH_FILTER: DataReportPayload = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: true,
    eventReportsPayload: [
        {
            hasFabricSensitiveData: true,
            eventData: {
                path: {
                    endpointId: EndpointNumber(0),
                    clusterId: ClusterId(0x28),
                    eventId: EventId(0),
                },
                tlv: TlvStartUpEvent,
                payload: {
                    softwareVersion: 2,
                },
                eventNumber: EventNumber(3),
                priority: 2,
                epochTimestamp: MockTime.epoch.getTime(),
            },
        },
    ],
};

const INVALID_SUBSCRIBE_REQUEST: SubscribeRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    isFabricFiltered: true,
    attributeRequests: [
        { endpointId: EndpointNumber(0), clusterId: ClusterId(0x99), attributeId: AttributeId(2) },
        { endpointId: EndpointNumber(99) },
    ],
    eventRequests: [
        { endpointId: EndpointNumber(0), clusterId: ClusterId(0x99), eventId: EventId(2) },
        { endpointId: EndpointNumber(99) },
    ],
    keepSubscriptions: true,
    minIntervalFloorSeconds: 1,
    maxIntervalCeilingSeconds: 2,
};

const WRITE_REQUEST: WriteRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    writeRequests: [
        {
            path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(100) },
            data: TlvUInt8.encodeTlv(3),
        },
        {
            path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x99), attributeId: AttributeId(4) },
            data: TlvUInt8.encodeTlv(3),
        },
        {
            path: { endpointId: EndpointNumber(1), clusterId: ClusterId(0x28), attributeId: AttributeId(4) },
            data: TlvUInt8.encodeTlv(3),
            dataVersion: 0x80808081,
        },
        {
            path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(5) },
            data: TlvString.encodeTlv("test"),
            dataVersion: 0x80808081,
        },
        {
            path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(6) },
            data: TlvString.encodeTlv("AB"),
            dataVersion: 0x80808090,
        },
        {
            path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(3) },
            data: TlvString.encodeTlv("test"),
            dataVersion: 0x80808081,
        },
    ],
    moreChunkedMessages: false,
};

const WRITE_RESPONSE: WriteResponse = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    writeResponses: [
        {
            path: { attributeId: AttributeId(100), clusterId: ClusterId(40), endpointId: EndpointNumber(0) },
            status: { clusterStatus: undefined, status: 134 },
        },
        {
            path: { attributeId: AttributeId(4), clusterId: ClusterId(0x99), endpointId: EndpointNumber(0) },
            status: { clusterStatus: undefined, status: 195 },
        },
        {
            path: { attributeId: AttributeId(4), clusterId: ClusterId(40), endpointId: EndpointNumber(1) },
            status: { clusterStatus: undefined, status: 127 },
        },
        {
            path: { attributeId: AttributeId(5), clusterId: ClusterId(40), endpointId: EndpointNumber(0) },
            status: { clusterStatus: undefined, status: 0 },
        },
        {
            path: { attributeId: AttributeId(6), clusterId: ClusterId(40), endpointId: EndpointNumber(0) },
            status: { clusterStatus: undefined, status: 146 },
        },
        {
            path: { attributeId: AttributeId(3), clusterId: ClusterId(40), endpointId: EndpointNumber(0) },
            status: { clusterStatus: undefined, status: 136 },
        },
    ],
};

const WRITE_REQUEST_TIMED_REQUIRED: WriteRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    writeRequests: [
        {
            path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(5) },
            data: TlvString.encodeTlv("test"),
            dataVersion: 0x80808081,
        },
    ],
    moreChunkedMessages: false,
};

const WRITE_RESPONSE_TIMED_REQUIRED: WriteResponse = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    writeResponses: [
        {
            path: { attributeId: AttributeId(5), clusterId: ClusterId(40), endpointId: EndpointNumber(0) },
            status: { clusterStatus: undefined, status: 0 },
        },
    ],
};

/*const WRITE_RESPONSE_TIMED_ERROR: WriteResponse = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    writeResponses: [
        {
            path: { attributeId: AttributeId(5), clusterId: ClusterId(40), endpointId: EndpointNumber(0) },
            status: { clusterStatus: undefined, status: 198 },
        },
    ],
};*/

const ILLEGAL_MASS_WRITE_REQUEST: WriteRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    writeRequests: [
        {
            path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x28), attributeId: AttributeId(0x5) },
            data: TlvString.encodeTlv("test"),
            dataVersion: 0x80808081,
        },
        {
            path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x99) },
            data: TlvString.encodeTlv("test"),
            dataVersion: 0x80808081,
        },
        {
            path: { endpointId: EndpointNumber(1), clusterId: ClusterId(0x28), attributeId: AttributeId(0x5) },
            data: TlvString.encodeTlv("test"),
            dataVersion: 0x80808081,
        },
    ],
    moreChunkedMessages: false,
};

const MASS_WRITE_REQUEST: WriteRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    writeRequests: [
        {
            path: { clusterId: ClusterId(0x28), attributeId: AttributeId(0x5) },
            data: TlvString.encodeTlv("test"),
            dataVersion: 0x80808081,
        },
    ],
    moreChunkedMessages: false,
};

const MASS_WRITE_RESPONSE: WriteResponse = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    writeResponses: [
        {
            path: { attributeId: AttributeId(5), clusterId: ClusterId(40), endpointId: EndpointNumber(0) },
            status: { clusterStatus: undefined, status: 0 },
        },
    ],
};

const TlvAclTestSchema = TlvObject({
    privilege: TlvField(1, TlvUInt8),
    authMode: TlvField(2, TlvUInt8),
    subjects: TlvField(3, TlvNullable(TlvUInt8)),
    targets: TlvField(4, TlvNullable(TlvUInt8)),
    fabricIndex: TlvOptionalField(254, TlvFabricIndex),
});

const CHUNKED_ARRAY_WRITE_REQUEST: WriteRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    writeRequests: [
        {
            path: { endpointId: EndpointNumber(0), clusterId: ClusterId(0x1f), attributeId: AttributeId(0) },
            data: TlvArray(TlvAclTestSchema).encodeTlv([]),
        },
        {
            path: {
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(0x1f),
                attributeId: AttributeId(0),
                listIndex: null,
            },
            data: TlvAclTestSchema.encodeTlv({
                privilege: 1,
                authMode: 2,
                subjects: null,
                targets: null,
            }),
        },
        {
            path: {
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(0x1f),
                attributeId: AttributeId(0),
                listIndex: null,
            },
            data: TlvAclTestSchema.encodeTlv({
                privilege: 1,
                authMode: 1,
                subjects: null,
                targets: null,
                fabricIndex: FabricIndex.NO_FABRIC,
            }),
        },
        {
            path: {
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(0x1f),
                attributeId: AttributeId(0),
                listIndex: null,
            },
            data: TlvAclTestSchema.encodeTlv({
                privilege: 1,
                authMode: 3,
                subjects: null,
                targets: null,
                fabricIndex: FabricIndex(2),
            }),
        },
    ],
    moreChunkedMessages: false,
};

const CHUNKED_ARRAY_WRITE_RESPONSE: WriteResponse = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    writeResponses: [
        {
            path: {
                attributeId: AttributeId(0),
                clusterId: ClusterId(31),
                endpointId: EndpointNumber(0),
            },
            status: { clusterStatus: undefined, status: 0 },
        },
        {
            path: {
                attributeId: AttributeId(0),
                clusterId: ClusterId(31),
                endpointId: EndpointNumber(0),
                listIndex: null,
            },
            status: { clusterStatus: undefined, status: 0 },
        },
        {
            path: {
                attributeId: AttributeId(0),
                clusterId: ClusterId(31),
                endpointId: EndpointNumber(0),
                listIndex: null,
            },
            status: { clusterStatus: undefined, status: 135 },
        },
        {
            path: {
                attributeId: AttributeId(0),
                clusterId: ClusterId(31),
                endpointId: EndpointNumber(0),
                listIndex: null,
            },
            status: { clusterStatus: undefined, status: 0 },
        },
    ],
};

const INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS: InvokeRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    invokeRequests: [
        {
            commandPath: {
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(6),
                commandId: CommandId(1),
            },
            commandFields: TlvNoArguments.encodeTlv(undefined),
        },
    ],
};

const INVOKE_COMMAND_REQUEST_TIMED_REQUIRED: InvokeRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    invokeRequests: [
        {
            commandPath: {
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(0x3c),
                commandId: CommandId(1),
            },
            commandFields: TlvOpenBasicCommissioningWindowRequest.encodeTlv({
                commissioningTimeout: 180,
            }),
        },
    ],
};

const INVOKE_COMMAND_RESPONSE_TIMED_REQUIRED: InvokeResponse = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    invokeResponses: [
        {
            status: {
                commandPath: { clusterId: ClusterId(0x3c), commandId: CommandId(1), endpointId: EndpointNumber(0) },
                status: { status: 198 },
            },
        },
    ],
};

const INVOKE_COMMAND_RESPONSE_TIMED_REQUIRED_SUCCESS: InvokeResponse = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    invokeResponses: [
        {
            status: {
                commandPath: { clusterId: ClusterId(0x3c), commandId: CommandId(1), endpointId: EndpointNumber(0) },
                status: { status: 0 },
            },
        },
    ],
};

const INVOKE_COMMAND_REQUEST_WITH_NO_ARGS: InvokeRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    invokeRequests: [
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(6), commandId: CommandId(1) },
        },
    ],
};

const INVOKE_COMMAND_REQUEST_MULTI_WILDCARD: InvokeRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    invokeRequests: [
        {
            commandPath: {
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(6),
                commandId: CommandId(1),
            },
            commandRef: 0,
        },
        {
            commandPath: { endpointId: undefined, clusterId: ClusterId(6), commandId: CommandId(0) },
            commandRef: 1,
        },
        {
            commandPath: { endpointId: undefined, clusterId: ClusterId(6), commandId: CommandId(99) },
            commandRef: 2,
        },
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(6), commandId: CommandId(100) },
            commandRef: 3,
        },
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(90), commandId: CommandId(1) },
            commandRef: 4,
        },
        {
            commandPath: { endpointId: EndpointNumber(99), clusterId: ClusterId(6), commandId: CommandId(1) },
            commandRef: 5,
        },
    ],
};

const INVOKE_COMMAND_REQUEST_MULTI_SAME: InvokeRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    invokeRequests: [
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(6), commandId: CommandId(1) },
            commandRef: 0,
        },
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(6), commandId: CommandId(1) },
            commandRef: 1,
        },
    ],
};

const INVOKE_COMMAND_REQUEST_MULTI: InvokeRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    invokeRequests: [
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(6), commandId: CommandId(0) },
            commandFields: TlvNoArguments.encodeTlv(undefined),
            commandRef: 1,
        },
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(6), commandId: CommandId(1) },
            commandFields: TlvNoArguments.encodeTlv(undefined),
            commandRef: 2,
        },
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(6), commandId: CommandId(2) },
            commandFields: TlvNoArguments.encodeTlv(undefined),
            commandRef: 3,
        },
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(6), commandId: CommandId(100) },
            commandFields: TlvNoArguments.encodeTlv(undefined),
            commandRef: 4,
        },
    ],
};

const INVOKE_COMMAND_REQUEST_INVALID: InvokeRequest = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    timedRequest: false,
    invokeRequests: [
        {
            commandPath: { endpointId: EndpointNumber(0), clusterId: ClusterId(6), commandId: CommandId(10) },
        },
    ],
};

const INVOKE_COMMAND_RESPONSE: InvokeResponse = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    invokeResponses: [
        {
            status: {
                commandPath: { clusterId: ClusterId(6), commandId: CommandId(1), endpointId: EndpointNumber(0) },
                status: { status: 0 },
            },
        },
    ],
};

const INVOKE_COMMAND_RESPONSE_BUSY: InvokeResponse = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    invokeResponses: [
        {
            status: {
                commandPath: { clusterId: ClusterId(6), commandId: CommandId(1), endpointId: EndpointNumber(0) },
                status: { status: 0x9c },
            },
        },
    ],
};

const INVOKE_COMMAND_RESPONSE_INVALID: InvokeResponse = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    invokeResponses: [
        {
            status: {
                commandPath: { clusterId: ClusterId(6), commandId: CommandId(10), endpointId: EndpointNumber(0) },
                status: { status: 0x81 },
            },
        },
    ],
};

const INVOKE_COMMAND_RESPONSE_MULTI: InvokeResponse = {
    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
    suppressResponse: false,
    invokeResponses: [
        {
            status: {
                commandPath: { clusterId: ClusterId(6), commandId: CommandId(100), endpointId: EndpointNumber(0) },
                commandRef: 4,
                status: { status: 129 },
            },
        },
        {
            status: {
                commandPath: { clusterId: ClusterId(6), commandId: CommandId(0), endpointId: EndpointNumber(0) },
                commandRef: 1,
                status: { status: 0 },
            },
        },
        {
            status: {
                commandPath: { clusterId: ClusterId(6), commandId: CommandId(1), endpointId: EndpointNumber(0) },
                commandRef: 2,
                status: { status: 0 },
            },
        },
        {
            status: {
                commandPath: { clusterId: ClusterId(6), commandId: CommandId(2), endpointId: EndpointNumber(0) },
                commandRef: 3,
                status: { status: 0 },
            },
        },
    ],
};

const wildcardTestCases: {
    testCase: string;
    clusterId: ClusterId;
    wildcardPathFilter?: TypeFromPartialBitSchema<typeof WildcardPathFlagsBitmap>;
    count: number;
}[] = [
    { testCase: "no", clusterId: ClusterId(0x28), wildcardPathFilter: undefined, count: 23 },
    { testCase: "skipRootNode", clusterId: ClusterId(0x28), wildcardPathFilter: { skipRootNode: true }, count: 0 }, // all sorted out
    {
        testCase: "skipGlobalAttributes",
        clusterId: ClusterId(0x28), // BasicInformationCluster
        wildcardPathFilter: { skipGlobalAttributes: true },
        count: 20,
    }, // 3 less
    {
        testCase: "skipAttributeList",
        clusterId: ClusterId(0x28), // BasicInformationCluster
        wildcardPathFilter: { skipAttributeList: true },
        count: 22,
    }, // 1 less
    {
        testCase: "skipCommandLists",
        clusterId: ClusterId(0x28), // BasicInformationCluster
        wildcardPathFilter: { skipCommandLists: true },
        count: 21,
    }, // 2 less
    {
        testCase: "skipFixedAttributes",
        clusterId: ClusterId(0x28), // BasicInformationCluster
        wildcardPathFilter: { skipFixedAttributes: true },
        count: 4,
    }, // 19 less
    {
        testCase: "skipChangesOmittedAttributes",
        clusterId: ClusterId(0x28), // BasicInformationCluster
        wildcardPathFilter: { skipChangesOmittedAttributes: true },
        count: 23,
    }, // nothing filtered
    {
        testCase: "no for WiFiDiag",
        clusterId: ClusterId(0x36),
        wildcardPathFilter: {},
        count: 10,
    }, // nothing filtered
    {
        testCase: "skipChangesOmittedAttributes",
        clusterId: ClusterId(0x36),
        wildcardPathFilter: { skipChangesOmittedAttributes: true },
        count: 9,
    }, // 1 filtered
    {
        testCase: "skipDiagnosticsClusters",
        clusterId: ClusterId(0x36),
        wildcardPathFilter: { skipDiagnosticsClusters: true },
        count: 0,
    }, // all filtered
];

async function fillIterableDataReport(data: {
    dataReport: BaseDataReport;
    payload?: DataReportPayloadIterator;
}): Promise<DataReportPayload> {
    const { dataReport: report, payload } = data;
    const dataReport: DataReportPayload = { ...report };

    if (payload !== undefined) {
        for await (const payloadItem of payload) {
            if ("attributeData" in payloadItem || "attributeStatus" in payloadItem) {
                dataReport.attributeReportsPayload = dataReport.attributeReportsPayload ?? [];
                dataReport.attributeReportsPayload.push(payloadItem);
            } else if ("eventData" in payloadItem || "eventStatus" in payloadItem) {
                dataReport.eventReportsPayload = dataReport.eventReportsPayload ?? [];
                dataReport.eventReportsPayload.push(payloadItem);
            }
        }
    }
    return dataReport;
}

class ThrowingOnOffServer extends OnOffServer {
    override on(): never {
        throw new MatterFlowError("boom");
    }
}

class EventedOnOffServer extends OnOffServer {
    declare events: EventedOnOffServer.Events;

    override on() {
        this.events.onCalled.emit(undefined);
        return super.on();
    }

    override off() {
        this.events.offCalled.emit(undefined);
        return super.off();
    }
}

namespace EventedOnOffServer {
    export class Events extends OnOffServer.Events {
        onCalled = new Observable();
        offCalled = new Observable();
    }
}

describe("InteractionProtocol", () => {
    let interactionProtocol: InteractionServer;
    let node: MockServerNode;
    const createdNodes = new Array<MockServerNode>();

    async function createNode(maxPathsPerInvoke = 100) {
        node = await MockServerNode.createOnline({
            type: MockServerNode.RootEndpoint.with(AdministratorCommissioningServer.with("Basic")),
            basicInformation: {
                dataModelRevision: 1,
                vendorName: "vendor",
                vendorId: VendorId(1),
                productName: "product",
                productId: 2,
                nodeLabel: "",
                uniqueId: "",
                hardwareVersion: 0,
                hardwareVersionString: "0",
                location: "US",
                localConfigDisabled: false,
                softwareVersion: 1,
                softwareVersionString: "v1",
                capabilityMinima: {
                    caseSessionsPerFabric: 100,
                    subscriptionsPerFabric: 100,
                },
                specificationVersion: Specification.SPECIFICATION_VERSION,
                maxPathsPerInvoke,
            },
            device: undefined,
        });

        createdNodes.push(node);
        interactionProtocol = node.env.get(InteractionServer);
    }

    beforeEach(async () => {
        await createNode();
    });

    afterEach(async () => {
        for (const created of createdNodes.splice(0)) {
            await created.close();
        }
    });

    describe("handleReadRequest", () => {
        it("replies with attributes and events", async () => {
            await node.act(agent => node.events.basicInformation.startUp.emit({ softwareVersion: 2 }, agent.context));

            const result = await interactionProtocol.handleReadRequest(
                await createDummyMessageExchange(node),
                READ_REQUEST,
                interaction.BarelyMockedMessage,
            );

            expect(await fillIterableDataReport(result)).deep.equals(READ_RESPONSE);
        });

        it("replies with attributes and events using (unused) version filter", async () => {
            await node.act(agent => node.events.basicInformation.startUp.emit({ softwareVersion: 2 }, agent.context));

            const result = await interactionProtocol.handleReadRequest(
                await createDummyMessageExchange(node),
                READ_REQUEST_WITH_UNUSED_FILTER,
                interaction.BarelyMockedMessage,
            );

            expect(await fillIterableDataReport(result)).deep.equals(READ_RESPONSE);
        });

        it("replies with attributes and events with active version filter", async () => {
            await node.act(agent => node.events.basicInformation.startUp.emit({ softwareVersion: 2 }, agent.context));

            const result = await interactionProtocol.handleReadRequest(
                await createDummyMessageExchange(node),
                READ_REQUEST_WITH_FILTER,
                interaction.BarelyMockedMessage,
            );

            expect(await fillIterableDataReport(result)).deep.equals(READ_RESPONSE_WITH_FILTER);
        });

        it("replies with events for wildcard read  returns correct order", async () => {
            await node.act(agent => node.events.basicInformation.startUp.emit({ softwareVersion: 2 }, agent.context));

            const result = await interactionProtocol.handleReadRequest(
                await createDummyMessageExchange(node),
                READ_REQUEST_WILDCARD_EVENTS,
                interaction.BarelyMockedMessage,
            );

            expect(await fillIterableDataReport(result)).deep.equals(READ_RESPONSE_WILDCARD_EVENTS);
        });

        it("replies with events for wildcard read active version filter", async () => {
            await node.act(agent => node.events.basicInformation.startUp.emit({ softwareVersion: 2 }, agent.context));

            const result = await interactionProtocol.handleReadRequest(
                await createDummyMessageExchange(node),
                READ_REQUEST_WILDCARD_EVENTS_WITH_FILTER,
                interaction.BarelyMockedMessage,
            );

            expect(await fillIterableDataReport(result)).deep.equals(READ_RESPONSE_WILDCARD_EVENTS_WITH_FILTER);
        });

        for (const { testCase, clusterId, wildcardPathFilter, count } of wildcardTestCases) {
            it(`replies with attributes with ${testCase} wildcard Filter`, async () => {
                node.behaviors.require(WiFiNetworkDiagnosticsServer, {
                    bssid: null,
                    securityType: null,
                    wiFiVersion: null,
                    channelNumber: null,
                    rssi: 0,
                });

                const result = await interactionProtocol.handleReadRequest(
                    await createDummyMessageExchange(node),
                    {
                        interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                        isFabricFiltered: true,
                        attributeRequests: [
                            {
                                endpointId: undefined,
                                clusterId,
                                attributeId: undefined,
                                wildcardPathFlags: wildcardPathFilter,
                            },
                        ],
                    },
                    interaction.BarelyMockedMessage,
                );

                expect((await fillIterableDataReport(result)).attributeReportsPayload?.length || 0).equals(count);
            });
        }

        async function readBasicInformationWithFilter(wildcardFilterConfigurationVersion?: number) {
            const result = await interactionProtocol.handleReadRequest(
                await createDummyMessageExchange(node),
                {
                    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                    isFabricFiltered: true,
                    attributeRequests: [
                        {
                            endpointId: undefined,
                            clusterId: ClusterId(0x28), // BasicInformation
                            attributeId: undefined,
                            wildcardPathFlags: { skipGlobalAttributes: true },
                            wildcardFilterConfigurationVersion,
                        },
                    ],
                },
                interaction.BarelyMockedMessage,
            );
            return (await fillIterableDataReport(result)).attributeReportsPayload?.length || 0;
        }

        // ConfigurationVersion defaults to 1; skipGlobalAttributes drops 3 of the 23 BasicInformation attributes.
        it("applies WildcardPathFlags when the filter version is current", async () => {
            expect(await readBasicInformationWithFilter(undefined)).equals(20); // omitted == current
            expect(await readBasicInformationWithFilter(1)).equals(20); // equal to current
        });

        it("ignores WildcardPathFlags when the configuration changed past the filter version", async () => {
            expect(await readBasicInformationWithFilter(0)).equals(23); // stale filter -> flags do not apply
        });

        it("rejects a read exceeding the path ceiling with PathsExhausted", async () => {
            const attributeRequests = Array.from({ length: 10_001 }, () => READ_REQUEST.attributeRequests![0]);

            await expect(
                interactionProtocol.handleReadRequest(
                    await createDummyMessageExchange(node),
                    { ...READ_REQUEST, attributeRequests, eventRequests: undefined },
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith(StatusResponseError, /exceeds maximum of 10000/);
        });
    });

    describe("handleSubscribeRequest", () => {
        // Success case is tested in Integration test
        it("errors when no path match the requested path's", async () => {
            const fabric = await node.addFabric();

            let statusSent = -1;
            let closed = false;
            const exchange = await createDummyMessageExchange(
                node,
                { fabric },
                false,
                false,
                (messageType, payload) => {
                    expect(messageType).equals(MessageType.StatusResponse);
                    statusSent = TlvStatusResponse.decode(payload).status;
                },
                undefined,
                () => {
                    closed = true;
                },
            );
            await interactionProtocol.handleSubscribeRequest(
                exchange,
                INVALID_SUBSCRIBE_REQUEST,
                new InteractionServerMessenger(exchange),
                interaction.BarelyMockedMessage,
            );
            expect(statusSent).equals(128);
            expect(closed).equals(true);
        });

        it("does not answer the subscriber's error status for the initial report with a status", async () => {
            const fabric = await node.addFabric();

            const sent = new Array<number>();
            let closed = false;
            const exchange = await createDummyMessageExchange(
                node,
                { fabric },
                false,
                false,
                messageType => {
                    sent.push(messageType);
                    if (messageType === MessageType.ReportData) {
                        return {
                            messageType: MessageType.StatusResponse,
                            payload: TlvStatusResponse.encode({
                                status: Status.Failure,
                                interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                            }),
                        };
                    }
                },
                undefined,
                () => {
                    closed = true;
                },
            );
            await interactionProtocol.handleSubscribeRequest(
                exchange,
                {
                    ...INVALID_SUBSCRIBE_REQUEST,
                    attributeRequests: [READ_REQUEST.attributeRequests![0]],
                    eventRequests: undefined,
                },
                new InteractionServerMessenger(exchange),
                interaction.BarelyMockedMessage,
            );

            expect(sent).deep.equals([MessageType.ReportData]);
            expect(closed).equals(true);
        });

        it("rejects a subscribe exceeding the path ceiling with PathsExhausted", async () => {
            const attributeRequests = Array.from(
                { length: 10_001 },
                () => INVALID_SUBSCRIBE_REQUEST.attributeRequests![0],
            );
            const exchange = await createDummyMessageExchange(node);

            await expect(
                interactionProtocol.handleSubscribeRequest(
                    exchange,
                    { ...INVALID_SUBSCRIBE_REQUEST, attributeRequests, eventRequests: undefined },
                    new InteractionServerMessenger(exchange),
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith(StatusResponseError, /exceeds maximum of 10000/);
        });
    });

    describe("handleWriteRequest", () => {
        it("write values and return errors on invalid values", async () => {
            const { messenger, getResponse } = createMockWriteMessenger();
            await interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node),
                WRITE_REQUEST,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(getResponse()).deep.equals(WRITE_RESPONSE);
            expect(node.state.basicInformation.nodeLabel).equals("test");
        });

        it("writes values when the request leaves out TimedRequest", async () => {
            const { timedRequest: _timedRequest, ...request } = WRITE_REQUEST;
            const { messenger, getResponse } = createMockWriteMessenger();
            await interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node),
                request,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(getResponse()).deep.equals(WRITE_RESPONSE);
            expect(node.state.basicInformation.nodeLabel).equals("test");
        });

        it("write chunked array values with Fabric Index handling", async () => {
            const fabric = await node.addFabric();
            await node.set({
                accessControl: {
                    subjectsPerAccessControlEntry: 4,
                    targetsPerAccessControlEntry: 4,
                    accessControlEntriesPerFabric: 4,
                },
            });

            const { messenger, getResponse } = createMockWriteMessenger();
            await interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node, { fabric }),
                CHUNKED_ARRAY_WRITE_REQUEST,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(getResponse()).deep.equals(CHUNKED_ARRAY_WRITE_RESPONSE);
            expect(node.state.accessControl.acl).deep.equals([
                {
                    privilege: 1,
                    authMode: 2,
                    subjects: null,
                    targets: null,
                    auxiliaryType: undefined,
                    fabricIndex: FabricIndex(fabric.fabricIndex), // Set from session
                },
                {
                    privilege: 1,
                    authMode: 3,
                    subjects: null,
                    targets: null,
                    auxiliaryType: undefined,
                    fabricIndex: FabricIndex(fabric.fabricIndex), // existing value 2, we override hard
                },
            ]);
        });

        it("write chunked array values across multiple messages", async () => {
            // Test that REPLACE_ALL in first message followed by ADD in second message works
            const fabric = await node.addFabric();
            await node.set({
                accessControl: {
                    subjectsPerAccessControlEntry: 4,
                    targetsPerAccessControlEntry: 4,
                    accessControlEntriesPerFabric: 4,
                },
            });

            // First message: REPLACE_ALL (empty array) with moreChunkedMessages=true
            const firstChunkRequest: WriteRequest = {
                interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                suppressResponse: false,
                timedRequest: false,
                moreChunkedMessages: true,
                writeRequests: [
                    {
                        path: {
                            endpointId: EndpointNumber(0),
                            clusterId: ClusterId(0x1f),
                            attributeId: AttributeId(0),
                        },
                        data: TlvArray(TlvAclTestSchema).encodeTlv([]),
                    },
                ],
            };

            // Second message: ADD entries with moreChunkedMessages=false
            const secondChunkRequest: WriteRequest = {
                interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                suppressResponse: false,
                timedRequest: false,
                moreChunkedMessages: false,
                writeRequests: [
                    {
                        path: {
                            endpointId: EndpointNumber(0),
                            clusterId: ClusterId(0x1f),
                            attributeId: AttributeId(0),
                            listIndex: null,
                        },
                        data: TlvAclTestSchema.encodeTlv({
                            privilege: 1,
                            authMode: 2,
                            subjects: null,
                            targets: null,
                        }),
                    },
                    {
                        path: {
                            endpointId: EndpointNumber(0),
                            clusterId: ClusterId(0x1f),
                            attributeId: AttributeId(0),
                            listIndex: null,
                        },
                        data: TlvAclTestSchema.encodeTlv({
                            privilege: 1,
                            authMode: 3,
                            subjects: null,
                            targets: null,
                        }),
                    },
                ],
            };

            // Create a messenger that returns the second chunk
            const responses: WriteResponse[] = [];
            const messenger = {
                sendStatus: () => {},
                sendDataReport: async () => {},
                send: async () => {},
                close: async () => {},
                sendWriteResponse: async (response: WriteResponse) => {
                    responses.push(response);
                },
                readNextWriteRequest: async () => ({
                    writeRequest: secondChunkRequest,
                }),
                sendInvokeResponseChunk: async () => true,
                sendInvokeResponse: async () => {},
            } as unknown as InteractionServerMessenger;

            await interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node, { fabric }),
                firstChunkRequest,
                messenger,
                interaction.BarelyMockedMessage,
            );

            // Should have received two responses (one per chunk)
            expect(responses.length).equals(2);

            // First chunk response - REPLACE_ALL success
            expect(responses[0].writeResponses.length).equals(1);
            expect(responses[0].writeResponses[0].status.status).equals(Status.Success);

            // Second chunk response - both ADD operations success
            expect(responses[1].writeResponses.length).equals(2);
            expect(responses[1].writeResponses[0].status.status).equals(Status.Success);
            expect(responses[1].writeResponses[1].status.status).equals(Status.Success);

            // Verify the final ACL list has both entries
            expect(node.state.accessControl.acl).deep.equals([
                {
                    privilege: 1,
                    authMode: 2,
                    subjects: null,
                    targets: null,
                    auxiliaryType: undefined,
                    fabricIndex: FabricIndex(fabric.fabricIndex),
                },
                {
                    privilege: 1,
                    authMode: 3,
                    subjects: null,
                    targets: null,
                    auxiliaryType: undefined,
                    fabricIndex: FabricIndex(fabric.fabricIndex),
                },
            ]);
        });

        it("answers BUSY to another exchange's write of an attribute while a chunked write holds it", async () => {
            const fabric = await node.addFabric();
            const nodeLabel = {
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(0x28),
                attributeId: AttributeId(5),
            };
            const write = (moreChunkedMessages: boolean, label: string) =>
                ({
                    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                    suppressResponse: false,
                    timedRequest: false,
                    moreChunkedMessages,
                    writeRequests: [{ path: nodeLabel, data: TlvString.encodeTlv(label) }],
                }) satisfies WriteRequest;

            const { promise: secondChunk, resolver: sendSecondChunk } = createPromise<{ writeRequest: WriteRequest }>();
            const { promise: firstChunkAnswered, resolver: answerFirstChunk } = createPromise<void>();
            const responses = new Array<WriteResponse>();
            const holder = interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node, { fabric }),
                write(true, "first"),
                {
                    sendWriteResponse: async (response: WriteResponse) => {
                        responses.push(response);
                        answerFirstChunk();
                    },
                    readNextWriteRequest: () => secondChunk,
                } as unknown as InteractionServerMessenger,
                interaction.BarelyMockedMessage,
            );
            await firstChunkAnswered;

            const competing = createMockWriteMessenger();
            await interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node, { fabric }),
                write(false, "competing"),
                competing.messenger,
                interaction.BarelyMockedMessage,
            );
            expect(competing.getResponse()?.writeResponses.map(({ status }) => status.status)).deep.equals([
                Status.Busy,
            ]);

            sendSecondChunk({ writeRequest: write(false, "second") });
            await holder;
            expect(node.state.basicInformation.nodeLabel).equals("second");
            expect(responses[1].writeResponses.map(({ status }) => status.status)).deep.equals([Status.Success]);

            const after = createMockWriteMessenger();
            await interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node, { fabric }),
                write(false, "after"),
                after.messenger,
                interaction.BarelyMockedMessage,
            );
            expect(after.getResponse()?.writeResponses.map(({ status }) => status.status)).deep.equals([
                Status.Success,
            ]);
            expect(node.state.basicInformation.nodeLabel).equals("after");
        });

        it("releases the attribute a chunked write held once the write moves to another attribute", async () => {
            const fabric = await node.addFabric();
            const attribute = (attributeId: number) => ({
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(0x28),
                attributeId: AttributeId(attributeId),
            });
            const nodeLabel = attribute(5);
            const location = attribute(6);
            const write = (
                moreChunkedMessages: boolean,
                path: WriteRequest["writeRequests"][number]["path"],
                value: string,
            ) =>
                ({
                    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                    suppressResponse: false,
                    timedRequest: false,
                    moreChunkedMessages,
                    writeRequests: [{ path, data: TlvString.encodeTlv(value) }],
                }) satisfies WriteRequest;
            const statusOf = async (request: WriteRequest) => {
                const { messenger, getResponse } = createMockWriteMessenger();
                await interactionProtocol.handleWriteRequest(
                    await createDummyMessageExchange(node, { fabric }),
                    request,
                    messenger,
                    interaction.BarelyMockedMessage,
                );
                return getResponse()?.writeResponses.map(({ status }) => status.status);
            };

            const nextChunks = [write(true, location, "XX"), write(false, location, "YY")];
            const waiting = new Array<() => void>();
            const chunkRequested = () => new Promise<void>(resolve => waiting.push(resolve));
            let requested = chunkRequested();
            let release: (() => void) | undefined;
            const holder = interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node, { fabric }),
                write(true, nodeLabel, "first"),
                {
                    sendWriteResponse: async () => {},
                    readNextWriteRequest: () => {
                        waiting.shift()?.();
                        return new Promise(resolve => {
                            release = () => resolve({ writeRequest: nextChunks.shift()! });
                        });
                    },
                } as unknown as InteractionServerMessenger,
                interaction.BarelyMockedMessage,
            );

            await requested;
            expect(await statusOf(write(false, nodeLabel, "other"))).deep.equals([Status.Busy]);

            requested = chunkRequested();
            release!();
            await requested;
            expect(await statusOf(write(false, nodeLabel, "other"))).deep.equals([Status.Success]);
            expect(await statusOf(write(false, location, "ZZ"))).deep.equals([Status.Busy]);

            release!();
            await holder;
            expect(node.state.basicInformation.location).equals("YY");
        });

        it("answers a write request without AttributeDataIBs with FAILURE and releases the held attribute", async () => {
            const fabric = await node.addFabric();
            const nodeLabel = {
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(0x28),
                attributeId: AttributeId(5),
            };
            const write = (moreChunkedMessages: boolean, value?: string) =>
                ({
                    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                    suppressResponse: false,
                    timedRequest: false,
                    moreChunkedMessages,
                    writeRequests: value === undefined ? [] : [{ path: nodeLabel, data: TlvString.encodeTlv(value) }],
                }) satisfies WriteRequest;
            const handle = async (request: WriteRequest, messenger = createMockWriteMessenger().messenger) =>
                interactionProtocol.handleWriteRequest(
                    await createDummyMessageExchange(node, { fabric }),
                    request,
                    messenger,
                    interaction.BarelyMockedMessage,
                );

            const statusOfFailure = async (handling: Promise<void>) => {
                const error = await handling.then(
                    () => undefined,
                    (error: unknown) => error,
                );
                expect(error).instanceOf(StatusResponseError);
                return error instanceof StatusResponseError ? error.code : undefined;
            };

            expect(await statusOfFailure(handle(write(false)))).equals(Status.Failure);
            expect(
                await statusOfFailure(handle(write(true, "first"), createMockWriteMessenger([write(false)]).messenger)),
            ).equals(Status.Failure);

            const { messenger, getResponse } = createMockWriteMessenger();
            await handle(write(false, "other"), messenger);
            expect(getResponse()?.writeResponses.map(({ status }) => status.status)).deep.equals([Status.Success]);
            expect(node.state.basicInformation.nodeLabel).equals("other");
        });

        it("skips an attribute a chunked write holds in another exchange's wildcard write", async () => {
            const fabric = await node.addFabric();
            const nodeLabel = {
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(0x28),
                attributeId: AttributeId(5),
            };
            const write = (
                moreChunkedMessages: boolean,
                path: WriteRequest["writeRequests"][number]["path"],
                label: string,
            ) =>
                ({
                    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                    suppressResponse: false,
                    timedRequest: false,
                    moreChunkedMessages,
                    writeRequests: [{ path, data: TlvString.encodeTlv(label) }],
                }) satisfies WriteRequest;

            const competing = createMockWriteMessenger();
            const competingExchange = await createDummyMessageExchange(node, { fabric });
            let labelAfterCompeting: string | undefined;
            await interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node, { fabric }),
                write(true, nodeLabel, "first"),
                {
                    // The first chunk is written but not yet answered
                    sendWriteResponse: async () => {
                        if (labelAfterCompeting !== undefined) {
                            return;
                        }
                        await interactionProtocol.handleWriteRequest(
                            competingExchange,
                            write(false, { clusterId: nodeLabel.clusterId, attributeId: nodeLabel.attributeId }, "x"),
                            competing.messenger,
                            interaction.BarelyMockedMessage,
                        );
                        labelAfterCompeting = node.state.basicInformation.nodeLabel;
                    },
                    readNextWriteRequest: async () => ({ writeRequest: write(false, nodeLabel, "second") }),
                } as unknown as InteractionServerMessenger,
                interaction.BarelyMockedMessage,
            );

            expect(competing.getResponse()?.writeResponses).deep.equals([]);
            expect(labelAfterCompeting).equals("first");
            expect(node.state.basicInformation.nodeLabel).equals("second");
        });

        it("answers BUSY to a write that overlaps another exchange's first chunk of the same attribute", async () => {
            const fabric = await node.addFabric();
            const nodeLabel = {
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(0x28),
                attributeId: AttributeId(5),
            };
            const write = (moreChunkedMessages: boolean, label: string) =>
                ({
                    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                    suppressResponse: false,
                    timedRequest: false,
                    moreChunkedMessages,
                    writeRequests: [{ path: nodeLabel, data: TlvString.encodeTlv(label) }],
                }) satisfies WriteRequest;
            const holderExchange = await createDummyMessageExchange(node, { fabric });
            const competingExchange = await createDummyMessageExchange(node, { fabric });

            const holder = interactionProtocol.handleWriteRequest(
                holderExchange,
                write(true, "first"),
                {
                    sendWriteResponse: async () => {},
                    readNextWriteRequest: async () => ({ writeRequest: write(false, "second") }),
                } as unknown as InteractionServerMessenger,
                interaction.BarelyMockedMessage,
            );
            const competing = createMockWriteMessenger();
            await interactionProtocol.handleWriteRequest(
                competingExchange,
                write(false, "competing"),
                competing.messenger,
                interaction.BarelyMockedMessage,
            );
            await holder;

            expect(competing.getResponse()?.writeResponses.map(({ status }) => status.status)).deep.equals([
                Status.Busy,
            ]);
            expect(node.state.basicInformation.nodeLabel).equals("second");
        });

        it("holds an attribute until the writes of its chunk are done when the chunk moves to another one", async () => {
            const fabric = await node.addFabric();
            const attribute = (attributeId: number) => ({
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(0x28),
                attributeId: AttributeId(attributeId),
            });
            const nodeLabel = attribute(5);
            const location = attribute(6);
            const write = (
                moreChunkedMessages: boolean,
                ...writes: [WriteRequest["writeRequests"][number]["path"], string][]
            ) =>
                ({
                    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                    suppressResponse: false,
                    timedRequest: false,
                    moreChunkedMessages,
                    writeRequests: writes.map(([path, value]) => ({ path, data: TlvString.encodeTlv(value) })),
                }) satisfies WriteRequest;
            const competingExchange = await createDummyMessageExchange(node, { fabric });

            const competing = createMockWriteMessenger();
            let competingWrite: Promise<void> | undefined;
            node.events.basicInformation.nodeLabel$Changing.on(value => {
                if (value === "second" && competingWrite === undefined) {
                    competingWrite = interactionProtocol.handleWriteRequest(
                        competingExchange,
                        write(false, [nodeLabel, "competing"]),
                        competing.messenger,
                        interaction.BarelyMockedMessage,
                    );
                }
            });

            const chunks = [write(true, [nodeLabel, "second"], [location, "XX"]), write(false, [location, "YY"])];
            await interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node, { fabric }),
                write(true, [nodeLabel, "first"]),
                {
                    sendWriteResponse: async () => {},
                    readNextWriteRequest: async () => ({ writeRequest: chunks.shift()! }),
                } as unknown as InteractionServerMessenger,
                interaction.BarelyMockedMessage,
            );
            await competingWrite;

            expect(competing.getResponse()?.writeResponses.map(({ status }) => status.status)).deep.equals([
                Status.Busy,
            ]);
            expect(node.state.basicInformation.nodeLabel).equals("second");
            expect(node.state.basicInformation.location).equals("YY");
        });

        it("does not hold the attribute of a write that fits one message", async () => {
            const fabric = await node.addFabric();
            const nodeLabel = {
                endpointId: EndpointNumber(0),
                clusterId: ClusterId(0x28),
                attributeId: AttributeId(5),
            };
            const write = (label: string) =>
                ({
                    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                    suppressResponse: false,
                    timedRequest: false,
                    moreChunkedMessages: false,
                    writeRequests: [{ path: nodeLabel, data: TlvString.encodeTlv(label) }],
                }) satisfies WriteRequest;

            const competing = createMockWriteMessenger();
            const competingExchange = await createDummyMessageExchange(node, { fabric });
            await interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node, { fabric }),
                write("first"),
                {
                    sendWriteResponse: () =>
                        interactionProtocol.handleWriteRequest(
                            competingExchange,
                            write("competing"),
                            competing.messenger,
                            interaction.BarelyMockedMessage,
                        ),
                } as unknown as InteractionServerMessenger,
                interaction.BarelyMockedMessage,
            );

            expect(competing.getResponse()?.writeResponses.map(({ status }) => status.status)).deep.equals([
                Status.Success,
            ]);
            expect(node.state.basicInformation.nodeLabel).equals("competing");
        });

        it("rejects mass write with wildcard attribute", async () => {
            const { messenger } = createMockWriteMessenger();
            await expect(
                interactionProtocol.handleWriteRequest(
                    await createDummyMessageExchange(node),
                    ILLEGAL_MASS_WRITE_REQUEST,
                    messenger,
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith("Wildcard path write must specify a clusterId and attributeId");
        });

        it("performs mass write with wildcard endpoint", async () => {
            const { messenger, getResponse } = createMockWriteMessenger();
            await interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node),
                MASS_WRITE_REQUEST,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(getResponse()).deep.equals(MASS_WRITE_RESPONSE);
            expect(node.state.basicInformation.location).equals("US");
            expect(node.state.basicInformation.nodeLabel).equals("test");
        });

        it("write values and return errors on invalid values timed interaction mismatch request", async () => {
            let timedInteractionCleared = false;
            const messageExchange = await createDummyMessageExchange(node, undefined, false, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const timedWriteRequest = { ...WRITE_REQUEST, timedRequest: true };
            const { messenger } = createMockWriteMessenger();
            await expect(
                interactionProtocol.handleWriteRequest(
                    messageExchange,
                    timedWriteRequest,
                    messenger,
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith(
                "timedRequest flag of write interaction (true) mismatch with expected timed interaction (false).",
            );

            expect(timedInteractionCleared).equals(false);
            expect(node.state.basicInformation.nodeLabel).equals("");
        });

        it("write values and return errors on invalid values timed interaction mismatch timed expected", async () => {
            let timedInteractionCleared = false;
            const messageExchange = await createDummyMessageExchange(node, undefined, true, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const { messenger } = createMockWriteMessenger();
            await expect(
                interactionProtocol.handleWriteRequest(
                    messageExchange,
                    WRITE_REQUEST,
                    messenger,
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith(
                "timedRequest flag of write interaction (false) mismatch with expected timed interaction (true).",
            );

            expect(timedInteractionCleared).equals(false);
            expect(node.state.basicInformation.nodeLabel).equals("");
        });

        /*
        // In the past we used an especially patched BasicInformation cluster where declared an attribute as "timed"
        // Not that easy to tweak now, so lets leave that case out for now until we have a better way to test it.
        it("write values and return errors on invalid values timed interaction required by attribute", async () => {
            let timedInteractionCleared = false;
            const messageExchange = await createDummyMessageExchange(node, undefined, false, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const { messenger, getResponse } = createMockWriteMessenger();
            await interactionProtocol.handleWriteRequest(
                messageExchange,
                WRITE_REQUEST_TIMED_REQUIRED,
                interaction.BarelyMockedMessage,
                messenger,
            );

            expect(getResponse()).deep.equals(WRITE_RESPONSE_TIMED_ERROR);
            expect(timedInteractionCleared).equals(false);
            expect(node.state.basicInformation.nodeLabel).equals("");
        });*/

        it("write values and return errors on invalid values timed interaction required by attribute success", async () => {
            let timedInteractionCleared = false;

            const messageExchange = await createDummyMessageExchange(node, undefined, true, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const timedWriteRequest = { ...WRITE_REQUEST_TIMED_REQUIRED, timedRequest: true };
            const { messenger, getResponse } = createMockWriteMessenger();
            await interactionProtocol.handleWriteRequest(
                messageExchange,
                timedWriteRequest,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(getResponse()).deep.equals(WRITE_RESPONSE_TIMED_REQUIRED);
            expect(timedInteractionCleared).equals(true);
            expect(node.state.basicInformation.nodeLabel).equals("test");
        });

        it("write values and return errors on invalid values timed interaction expired", async () => {
            let timedInteractionCleared = false;
            const messageExchange = await createDummyMessageExchange(node, undefined, true, true, undefined, () => {
                timedInteractionCleared = true;
            });
            const timedWriteRequest = { ...WRITE_REQUEST, timedRequest: true };
            const { messenger } = createMockWriteMessenger();
            await expect(
                interactionProtocol.handleWriteRequest(
                    messageExchange,
                    timedWriteRequest,
                    messenger,
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith("Timed request window expired. Decline write request.");

            expect(timedInteractionCleared).equals(true);
            expect(node.state.basicInformation.nodeLabel).equals("");
        });

        it("writes a group write that leaves out SuppressResponse without answering it", async () => {
            const { suppressResponse: _suppressResponse, timedRequest: _timedRequest, ...request } = WRITE_REQUEST;
            const { messenger, getResponse } = createMockWriteMessenger();
            await interactionProtocol.handleWriteRequest(
                await createDummyMessageExchange(node),
                request,
                messenger,
                interaction.BarelyMockedGroupMessage,
            );

            expect(getResponse()).undefined;
            expect(node.state.basicInformation.nodeLabel).equals("test");
        });

        it("refuses a chunked group write that leaves out SuppressResponse", async () => {
            const { suppressResponse: _suppressResponse, ...request } = { ...WRITE_REQUEST, moreChunkedMessages: true };
            const { messenger } = createMockWriteMessenger();
            await expect(
                interactionProtocol.handleWriteRequest(
                    await createDummyMessageExchange(node),
                    request,
                    messenger,
                    interaction.BarelyMockedGroupMessage,
                ),
            ).rejectedWith("MoreChunkedMessages and SuppressResponse cannot be used together in write messages");
            expect(node.state.basicInformation.nodeLabel).equals("");
        });

        it("refuses a group write with SuppressResponse false", async () => {
            const { messenger } = createMockWriteMessenger();
            await expect(
                interactionProtocol.handleWriteRequest(
                    await createDummyMessageExchange(node),
                    WRITE_REQUEST,
                    messenger,
                    interaction.BarelyMockedGroupMessage,
                ),
            ).rejectedWith("Write requests are only allowed as group casts when suppressResponse=true.");
        });

        it("write values and return errors on invalid values timed interaction in group message", async () => {
            let timedInteractionCleared = false;
            const messageExchange = await createDummyMessageExchange(node, undefined, true, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const timedWriteRequest = { ...WRITE_REQUEST, timedRequest: true };
            const { messenger } = createMockWriteMessenger();
            await expect(
                interactionProtocol.handleWriteRequest(
                    messageExchange,
                    timedWriteRequest,
                    messenger,
                    interaction.BarelyMockedGroupMessage,
                ),
            ).rejectedWith("Write requests are only allowed on unicast sessions when a timed interaction is running.");

            expect(timedInteractionCleared).equals(true);
            expect(node.state.basicInformation.nodeLabel).equals("");
        });

        it("write values and return errors on invalid values in timed interaction", async () => {
            let timedInteractionCleared = false;
            const messageExchange = await createDummyMessageExchange(node, undefined, true, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const timedWriteRequest = { ...WRITE_REQUEST, timedRequest: true };
            const { messenger, getResponse } = createMockWriteMessenger();
            await interactionProtocol.handleWriteRequest(
                messageExchange,
                timedWriteRequest,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(timedInteractionCleared).equals(true);
            expect(getResponse()).deep.equals(WRITE_RESPONSE);
            expect(node.state.basicInformation.nodeLabel).equals("test");
        });
    });

    describe("handleInvokeRequest", () => {
        let onOffState = false;
        let triggeredOn = false;
        let triggeredOff = false;

        function initilizeOnOff() {
            onOffState = false;

            node.behaviors.require(EventedOnOffServer, { onOff: onOffState });
            node.eventsOf(EventedOnOffServer).onOff$Changed.on(value => {
                onOffState = value;
            });
            node.eventsOf(EventedOnOffServer).onCalled.on(() => {
                triggeredOn = true;
            });
            node.eventsOf(EventedOnOffServer).offCalled.on(() => {
                triggeredOff = true;
            });
        }

        beforeEach(async () => {
            initilizeOnOff();
        });

        it("invoke command with empty args", async () => {
            const exchange = await createDummyMessageExchange(node);
            const { messenger, getResponse } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(decodeInvokeResponse(getResponse()!)).deep.equals(INVOKE_COMMAND_RESPONSE);
            expect(onOffState).equals(true);
        });

        it("invokes a command whose request leaves out SuppressResponse and TimedRequest", async () => {
            const {
                suppressResponse: _suppressResponse,
                timedRequest: _timedRequest,
                ...request
            } = INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS;
            const exchange = await createDummyMessageExchange(node);
            const { messenger, getResponse } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                request,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(decodeInvokeResponse(getResponse()!)).deep.equals(INVOKE_COMMAND_RESPONSE);
            expect(onOffState).equals(true);
        });

        it("invoke command with no args", async () => {
            const exchange = await createDummyMessageExchange(node);
            const { messenger, getResponse } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                INVOKE_COMMAND_REQUEST_WITH_NO_ARGS,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(decodeInvokeResponse(getResponse()!)).deep.equals(INVOKE_COMMAND_RESPONSE);
            expect(onOffState).equals(true);
        });

        it("invalid invoke command", async () => {
            const exchange = await createDummyMessageExchange(node);
            const { messenger, getResponse } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                INVOKE_COMMAND_REQUEST_INVALID,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(decodeInvokeResponse(getResponse()!)).deep.equals(INVOKE_COMMAND_RESPONSE_INVALID);
            expect(onOffState).equals(false);
        });

        it("throws on multi invoke commands with wildcards", async () => {
            const exchange = await createDummyMessageExchange(node);
            const { messenger } = createMockInvokeMessenger();
            await expect(
                interactionProtocol.handleInvokeRequest(
                    exchange,
                    INVOKE_COMMAND_REQUEST_MULTI_WILDCARD,
                    messenger,
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith("Wildcard path must not be used with multiple invokes");
        });

        it("throws on multi invoke commands with one 1 allowed", async () => {
            onOffState = false;
            triggeredOn = false;
            triggeredOff = false;

            const exchange = await createDummyMessageExchange(node);

            await createNode(1);
            initilizeOnOff();

            const { messenger } = createMockInvokeMessenger();
            await expect(
                interactionProtocol.handleInvokeRequest(
                    exchange,
                    INVOKE_COMMAND_REQUEST_MULTI,
                    messenger,
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith("Only 1 invoke requests are supported in one message. This message contains 4");

            //expect(result, INVOKE_COMMAND_RESPONSE_MULTI); // TODO Add again later when we support it officially
            expect(triggeredOn).equals(false);
            expect(triggeredOff).equals(false);
            expect(onOffState).equals(false);
        });

        it("multi invoke commands are ok", async () => {
            onOffState = false;
            triggeredOn = false;
            triggeredOff = false;

            const exchange = await createDummyMessageExchange(node);

            const { messenger, getResponse } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                INVOKE_COMMAND_REQUEST_MULTI,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(decodeInvokeResponse(getResponse()!)).deep.equals(INVOKE_COMMAND_RESPONSE_MULTI); // TODO Add again later when we support it officially
            expect(triggeredOn).equals(true);
            expect(triggeredOff).equals(true);
            expect(onOffState).equals(false);
        });

        it("multi invoke response is split into multiple messages if needed", async () => {
            onOffState = false;
            triggeredOn = false;
            triggeredOff = false;

            const exchange = await createDummyMessageExchange(node);

            await createNode(200);
            initilizeOnOff();

            const request = {
                ...INVOKE_COMMAND_REQUEST_MULTI,
            };
            request.invokeRequests = [...request.invokeRequests];
            for (let i = 1; i < 100; i++) {
                request.invokeRequests.push({
                    commandPath: {
                        endpointId: EndpointNumber(0),
                        clusterId: ClusterId(6),
                        commandId: CommandId(100 + i),
                    },
                    commandFields: TlvNoArguments.encodeTlv(undefined),
                    commandRef: i + 4,
                });
            }

            // Create a mock messenger that captures intermediate chunks
            const { messenger, getResponse, getChunks } = createMockInvokeMessenger();

            await interactionProtocol.handleInvokeRequest(
                exchange,
                request,
                messenger,
                interaction.BarelyMockedMessage,
            );

            // Combine intermediate chunks with final result
            const allResults = [...getChunks(), getResponse()!];
            expect(allResults.length).equals(3);
            expect(
                allResults[0].invokeResponses.length +
                    allResults[1].invokeResponses.length +
                    allResults[2].invokeResponses.length,
            ).equals(103);
            // Note: moreChunkedMessages is set by the messenger, not the handler
            expect(triggeredOn).equals(true);
            expect(triggeredOff).equals(true);
            expect(onOffState).equals(false);
        });

        it("keeps already-sent chunks when a command on a later endpoint throws", async () => {
            await createNode(200);
            initilizeOnOff();

            const device = new Endpoint(OnOffLightDevice.with(ThrowingOnOffServer));
            await node.add(device);

            // Fill endpoint 0 so its chunk exceeds the payload limit and is transmitted before endpoint 1 runs
            const invokeRequests = new Array<InvokeRequest["invokeRequests"][number]>();
            for (let i = 0; i < 100; i++) {
                invokeRequests.push({
                    commandPath: {
                        endpointId: EndpointNumber(0),
                        clusterId: ClusterId(6),
                        commandId: CommandId(100 + i),
                    },
                    commandFields: TlvNoArguments.encodeTlv(undefined),
                    commandRef: i + 1,
                });
            }
            invokeRequests.push({
                commandPath: { endpointId: EndpointNumber(1), clusterId: ClusterId(6), commandId: CommandId(1) },
                commandFields: TlvNoArguments.encodeTlv(undefined),
                commandRef: 101,
            });

            const exchange = await createDummyMessageExchange(node);
            const { messenger, getResponse, getChunks } = createMockInvokeMessenger();

            await interactionProtocol.handleInvokeRequest(
                exchange,
                { ...INVOKE_COMMAND_REQUEST_MULTI, invokeRequests },
                messenger,
                interaction.BarelyMockedMessage,
            );

            const chunks = getChunks();
            expect(chunks.length).greaterThan(0);

            const responses = [...chunks, getResponse()!].flatMap(result =>
                result.invokeResponses.map(encoded => TlvInvokeResponseData.decodeTlv(encoded)),
            );
            expect(responses.length).equals(101);

            expect(responses.find(response => response.status?.commandRef === 101)?.status?.status.status).equals(
                Status.Failure,
            );
            expect(
                chunks.flatMap(chunk => chunk.invokeResponses.map(encoded => TlvInvokeResponseData.decodeTlv(encoded)))
                    .length,
            ).greaterThan(0);
        });

        it("sends no response under SuppressResponse when a command throws", async () => {
            node.eventsOf(EventedOnOffServer).onCalled.on(() => {
                throw new MatterFlowError("boom");
            });

            const exchange = await createDummyMessageExchange(node);
            const { messenger, getResponse, getChunks } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                INVOKE_ON_OFF_SUPPRESSED,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(getResponse()).equals(undefined);
            expect(getChunks().length).equals(0);
            expect(onOffState).equals(false);
        });

        it("sends no response under SuppressResponse when only a status is generated", async () => {
            const exchange = await createDummyMessageExchange(node);
            const { messenger, getResponse, getChunks } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                INVOKE_ON_OFF_SUPPRESSED,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(getResponse()).equals(undefined);
            expect(getChunks().length).equals(0);
            expect(onOffState).equals(true);
        });

        it("sends no response under SuppressResponse when a CommandDataIB is generated", async () => {
            const exchange = await createDummyMessageExchange(node);
            const { messenger, getResponse, getChunks } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                INVOKE_STATUS_AND_DATA_SUPPRESSED,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(getResponse()).equals(undefined);
            expect(getChunks().length).equals(0);
            expect(onOffState).equals(true);
            expect(node.state.generalCommissioning.breadcrumb).equals(2);
        });

        it("throws on multi invoke commands with one same commands", async () => {
            const exchange = await createDummyMessageExchange(node);
            const { messenger } = createMockInvokeMessenger();
            await expect(
                interactionProtocol.handleInvokeRequest(
                    exchange,
                    INVOKE_COMMAND_REQUEST_MULTI_SAME,
                    messenger,
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith("Duplicate concrete command path 0.onOff.on on batch invoke");
        });

        it("handles StatusResponseError gracefully", async () => {
            node.eventsOf(EventedOnOffServer).onOff$Changing.on(() => {
                throw new StatusResponseError("Sorry so swamped", Status.Busy);
            });

            const exchange = await createDummyMessageExchange(node);
            const { messenger, getResponse } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                { ...INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS },
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(decodeInvokeResponse(getResponse()!)).deep.equals(INVOKE_COMMAND_RESPONSE_BUSY);
        });

        it("invoke command with timed interaction mismatch request", async () => {
            let timedInteractionCleared = false;
            const exchange = await createDummyMessageExchange(node, undefined, false, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const { messenger } = createMockInvokeMessenger();
            await expect(
                interactionProtocol.handleInvokeRequest(
                    exchange,
                    { ...INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS, timedRequest: true },
                    messenger,
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith(
                "timedRequest flag of invoke interaction (true) mismatch with expected timed interaction (false).",
            );

            expect(timedInteractionCleared).equals(false);
            expect(onOffState).equals(false);
        });

        it("invoke command with timed interaction mismatch timed expected", async () => {
            let timedInteractionCleared = false;
            const exchange = await createDummyMessageExchange(node, undefined, true, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const { messenger } = createMockInvokeMessenger();
            await expect(
                interactionProtocol.handleInvokeRequest(
                    exchange,
                    INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS,
                    messenger,
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith(
                "timedRequest flag of invoke interaction (false) mismatch with expected timed interaction (true).",
            );

            expect(timedInteractionCleared).equals(false);
            expect(onOffState).equals(false);
        });

        it("invoke command with timed interaction expired", async () => {
            let timedInteractionCleared = false;
            const exchange = await createDummyMessageExchange(node, undefined, true, true, undefined, () => {
                timedInteractionCleared = true;
            });
            const { messenger } = createMockInvokeMessenger();
            await expect(
                interactionProtocol.handleInvokeRequest(
                    exchange,
                    { ...INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS, timedRequest: true },
                    messenger,
                    interaction.BarelyMockedMessage,
                ),
            ).rejectedWith("Timed request window expired. Decline invoke request.");

            expect(timedInteractionCleared).equals(true);
            expect(onOffState).equals(false);
        });

        it("invoke command with timed interaction as group message", async () => {
            let timedInteractionCleared = false;
            const exchange = await createDummyMessageExchange(node, undefined, true, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const { messenger } = createMockInvokeMessenger();
            await expect(
                interactionProtocol.handleInvokeRequest(
                    exchange,
                    { ...INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS, timedRequest: true },
                    messenger,
                    interaction.BarelyMockedGroupMessage,
                ),
            ).rejectedWith("Invoke requests are only allowed on unicast sessions when a timed interaction is running.");

            expect(timedInteractionCleared).equals(true);
            expect(onOffState).equals(false);
        });

        it("invoke command as group message completes dispatch without touching the exchange channel", async () => {
            const fabric = await node.addFabric();
            const exchange = await createDummyMessageExchange(node, { fabric });
            const { messenger } = createMockInvokeMessenger();

            // Inbound group sessions have no channel; group dispatch must not read exchange.channel (which throws).
            // The dummy exchange has no channel either, so any such access fails this test.
            await interactionProtocol.handleInvokeRequest(
                exchange,
                INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS,
                messenger,
                interaction.BarelyMockedGroupMessage,
            );

            expect(onOffState).equals(true);
        });

        it("names the group a received group invoke was sent to on its log line", async () => {
            const fabric = await node.addFabric();
            const exchange = await createDummyMessageExchange(node, { fabric });
            const { messenger } = createMockInvokeMessenger();
            const lines = new Array<string>();
            Logger.destinations.capture = LogDestination({
                add(message: Diagnostic.Message) {
                    lines.push(LogFormat.formats.plain(message));
                },
            });

            try {
                await interactionProtocol.handleInvokeRequest(
                    exchange,
                    INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS,
                    messenger,
                    {
                        ...interaction.BarelyMockedGroupMessage,
                        packetHeader: { ...interaction.BarelyMockedGroupMessage.packetHeader, destGroupId: 7 },
                    },
                );
            } finally {
                delete Logger.destinations.capture;
            }

            expect(lines.some(line => /InteractionServer Invoke « .* group: 7 invokes: /.test(line))).true;
        });

        it("does not name a group on the log line of a received unicast invoke", async () => {
            const fabric = await node.addFabric();
            const exchange = await createDummyMessageExchange(node, { fabric });
            const { messenger } = createMockInvokeMessenger();
            const lines = new Array<string>();
            Logger.destinations.capture = LogDestination({
                add(message: Diagnostic.Message) {
                    lines.push(LogFormat.formats.plain(message));
                },
            });

            try {
                await interactionProtocol.handleInvokeRequest(
                    exchange,
                    INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS,
                    messenger,
                    interaction.BarelyMockedMessage,
                );
            } finally {
                delete Logger.destinations.capture;
            }

            const invokeLines = lines.filter(line => line.includes("InteractionServer Invoke «"));
            expect(invokeLines).length(1);
            expect(invokeLines[0]).not.match(/ group: /);
        });

        it("group invoke reports accessAllowed:true when the dispatched command returns a non-Success status", async () => {
            // A command that passes access control but then fails (here Busy) must still report accessAllowed=true:
            // per Groupcast spec §11.27.7.6.3 AccessAllowed reflects the access-control outcome, not command success.
            node.eventsOf(EventedOnOffServer).onOff$Changing.on(() => {
                throw new StatusResponseError("Sorry so swamped", Status.Busy);
            });

            const fabric = await node.addFabric();
            const exchange = await createDummyMessageExchange(node, { fabric });
            const { messenger } = createMockInvokeMessenger();

            const emitted = new Array<GroupMessageAuthenticatedInfo>();
            node.env.get(SessionManager).onGroupMessage.on(info => {
                if (info.kind === "authenticated") {
                    emitted.push(info);
                }
            });

            await interactionProtocol.handleInvokeRequest(
                exchange,
                INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS,
                messenger,
                interaction.BarelyMockedGroupMessage,
            );

            expect(emitted.length).equals(1);
            expect(emitted[0].accessAllowed).equals(true);
        });

        it("group invoke reports the source address of its own message", async () => {
            const fabric = await node.addFabric();
            const exchange = await createDummyMessageExchange(node, { fabric });
            const { messenger } = createMockInvokeMessenger();

            const emitted = new Array<GroupMessageAuthenticatedInfo>();
            node.env.get(SessionManager).onGroupMessage.on(info => {
                if (info.kind === "authenticated") {
                    emitted.push(info);
                }
            });

            await interactionProtocol.handleInvokeRequest(exchange, INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS, messenger, {
                ...interaction.BarelyMockedGroupMessage,
                receivedFrom: "fd00::7",
            });

            expect(emitted.length).equals(1);
            expect(emitted[0].sourceIp).equals("fd00::7");
        });

        // Characterization: dispatch-time behavior that passes without the decode-time GroupKeyMap check
        describe("group invoke", () => {
            const GROUP = GroupId(2);

            const GROUP_ON_REQUEST: InvokeRequest = {
                ...INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS,
                invokeRequests: [
                    {
                        commandPath: { clusterId: ClusterId(6), commandId: CommandId(1) },
                        commandFields: TlvNoArguments.encodeTlv(undefined),
                    },
                ],
            };

            const GROUP_MESSAGE = {
                ...interaction.BarelyMockedGroupMessage,
                packetHeader: { ...interaction.BarelyMockedGroupMessage.packetHeader, destGroupId: GROUP },
            };

            /**
             * A fabric whose key set 1 is mapped to {@link GROUP} on endpoint 0, an ACL that lets that group operate, and
             * an exchange on the group session that decode creates for a message authenticated with that key set.
             */
            async function receivedGroupMessage() {
                const fabric = await node.addFabric();
                await fabric.groups.setFromGroupKeySet({
                    groupKeySetId: 1,
                    groupKeySecurityPolicy: 0,
                    epochKey0: Bytes.fromHex("000102030405060708090a0b0c0d0e0f"),
                    epochStartTime0: 1,
                    epochKey1: null,
                    epochStartTime1: null,
                    epochKey2: null,
                    epochStartTime2: null,
                    groupKeyMulticastPolicy: 0,
                });
                fabric.groups.groupKeyIdMap = new Map([[GROUP, 1]]);
                fabric.groups.endpoints.set(GROUP, [EndpointNumber(0)]);
                await node.set({
                    accessControl: {
                        acl: [
                            {
                                authMode: AccessControl.AccessControlEntryAuthMode.Group,
                                fabricIndex: fabric.fabricIndex,
                                privilege: AccessControl.AccessControlEntryPrivilege.Operate,
                                subjects: null,
                                // Group entries reach endpoint 0 only through an explicit target
                                targets: [{ cluster: ClusterId(6), endpoint: EndpointNumber(0), deviceType: null }],
                            },
                        ],
                    },
                });

                const current = fabric.groups.keySets.currentKeyForId(1);
                const exchange = node.env.get(ExchangeManager).initiateExchangeForSession(
                    new GroupSession({
                        manager: node.env.get(SessionManager),
                        id: current.sessionId!,
                        fabric,
                        keySetId: 1,
                        operationalGroupKey: current.key,
                        operationalPrivacyKey: current.privacyKey,
                        peerNodeId: NodeId(0x1234),
                        multicastAddress: fabric.groups.multicastAddressFor(GROUP),
                        messageCounter: new MessageCounter(fabric.crypto),
                    }),
                    INTERACTION_PROTOCOL_ID,
                );

                const emitted = new Array<GroupMessageAuthenticatedInfo>();
                node.env.get(SessionManager).onGroupMessage.on(info => {
                    if (info.kind === "authenticated") {
                        emitted.push(info);
                    }
                });

                return { fabric, exchange, emitted };
            }

            it("executes a group command whose key set GroupKeyMap maps to the group", async () => {
                const { exchange, emitted } = await receivedGroupMessage();
                const { messenger } = createMockInvokeMessenger();

                await interactionProtocol.handleInvokeRequest(exchange, GROUP_ON_REQUEST, messenger, GROUP_MESSAGE);

                expect(onOffState).equals(true);
                expect(emitted.map(({ result, accessAllowed }) => ({ result, accessAllowed }))).deep.equals([
                    { result: Groupcast.GroupcastTestResult.Success, accessAllowed: true },
                ]);
            });

            it("reports success without access when access control filters every endpoint", async () => {
                const { exchange, emitted } = await receivedGroupMessage();
                const { messenger } = createMockInvokeMessenger();
                await node.set({ accessControl: { acl: [] } });

                await interactionProtocol.handleInvokeRequest(exchange, GROUP_ON_REQUEST, messenger, GROUP_MESSAGE);

                expect(onOffState).equals(false);
                expect(emitted.map(({ result, accessAllowed }) => ({ result, accessAllowed }))).deep.equals([
                    { result: Groupcast.GroupcastTestResult.Success, accessAllowed: false },
                ]);
            });

            it("reports failed authentication when GroupKeyMap changed between decode and dispatch", async () => {
                const { fabric, exchange, emitted } = await receivedGroupMessage();
                const { messenger } = createMockInvokeMessenger();
                fabric.groups.groupKeyIdMap = new Map([[GroupId(3), 1]]);

                await interactionProtocol.handleInvokeRequest(exchange, GROUP_ON_REQUEST, messenger, GROUP_MESSAGE);

                expect(onOffState).equals(false);
                expect(emitted.map(({ result, groupId, fabric }) => ({ result, groupId, fabric }))).deep.equals([
                    { result: Groupcast.GroupcastTestResult.FailedAuth, groupId: undefined, fabric },
                ]);
            });
        });

        it("invoke command with with timed interaction success", async () => {
            let timedInteractionCleared = false;
            const exchange = await createDummyMessageExchange(node, undefined, true, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const { messenger, getResponse } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                { ...INVOKE_COMMAND_REQUEST_WITH_EMPTY_ARGS, timedRequest: true },
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(decodeInvokeResponse(getResponse()!)).deep.equals(INVOKE_COMMAND_RESPONSE);
            expect(onOffState).equals(true);
            expect(timedInteractionCleared).equals(true);
        });

        it("invoke command with with timed interaction required by command errors when not send as timed request", async () => {
            const fabric = await node.addFabric();

            let timedInteractionCleared = false;
            const exchange = await createDummyMessageExchange(node, { fabric }, false, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const { messenger, getResponse } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                INVOKE_COMMAND_REQUEST_TIMED_REQUIRED,
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(decodeInvokeResponse(getResponse()!)).deep.equals(INVOKE_COMMAND_RESPONSE_TIMED_REQUIRED);
            expect(timedInteractionCleared).equals(false);
        });

        it("invoke command with timed interaction required by command success", async () => {
            const fabric = await node.addFabric();

            let timedInteractionCleared = false;
            const exchange = await createDummyMessageExchange(node, { fabric }, true, false, undefined, () => {
                timedInteractionCleared = true;
            });
            const { messenger, getResponse } = createMockInvokeMessenger();
            await interactionProtocol.handleInvokeRequest(
                exchange,
                { ...INVOKE_COMMAND_REQUEST_TIMED_REQUIRED, timedRequest: true },
                messenger,
                interaction.BarelyMockedMessage,
            );

            expect(decodeInvokeResponse(getResponse()!)).deep.equals(INVOKE_COMMAND_RESPONSE_TIMED_REQUIRED_SUCCESS);
            expect(timedInteractionCleared).equals(true);
        });
    });
});
