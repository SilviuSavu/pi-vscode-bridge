import type { AnyDapProtocolMessage, DapMirrorLeg, DapProtocolMirrorEvent } from "./types";

function cloneMessage<T>(message: T): T {
    return JSON.parse(JSON.stringify(message)) as T;
}

export function createMirrorEvent(sessionId: string, leg: DapMirrorLeg, message: AnyDapProtocolMessage): DapProtocolMirrorEvent {
    return {
        sessionId,
        timestamp: new Date().toISOString(),
        leg,
        message: cloneMessage(message),
    };
}
