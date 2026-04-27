import type * as vscode from "vscode";
import type {
    DapSessionDetails,
    DapSessionSummary,
    NormalizedPiProxyConfig,
    ProxySessionState,
    ProxySessionTransportState,
    UpstreamTransportConfig,
} from "./types";

function transportStateFromConfig(config: UpstreamTransportConfig): ProxySessionTransportState {
    switch (config.kind) {
        case "executable":
            return {
                kind: "executable",
                command: config.command,
                args: [...config.args],
                cwd: config.cwd,
            };
        case "tcp":
            return {
                kind: "tcp",
                host: config.host,
                port: config.port,
            };
        case "pipe":
            return {
                kind: "pipe",
                path: config.path,
            };
    }
}

function cloneJsonObject<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

export function createProxySessionState(session: vscode.DebugSession, normalizedConfig: NormalizedPiProxyConfig): ProxySessionState {
    return {
        sessionId: session.id,
        vscodeSessionId: session.id,
        name: session.name,
        debugType: session.type,
        request: normalizedConfig.request,
        workspaceFolder: session.workspaceFolder?.uri.fsPath,
        startedAt: new Date().toISOString(),
        lifecycle: "created",
        transport: transportStateFromConfig(normalizedConfig.upstreamTransport),
        mirrorToPi: normalizedConfig.mirrorToPi,
        sessionLabel: normalizedConfig.sessionLabel,
        configuration: cloneJsonObject((session.configuration ?? {}) as Record<string, unknown>),
        normalizedConfig,
        pendingEditorRequests: new Map(),
        pendingPiRequests: new Map(),
        pendingAdapterRequests: new Map(),
        nextProxyToAdapterSeq: 1,
        nextProxyToEditorSeq: 1,
        adapterCapabilities: undefined,
        lastError: undefined,
    };
}

export function toDapSessionSummary(state: ProxySessionState): DapSessionSummary {
    return {
        sessionId: state.sessionId,
        vscodeSessionId: state.vscodeSessionId,
        name: state.name,
        type: state.debugType,
        request: state.request,
        workspaceFolder: state.workspaceFolder,
        startedAt: state.startedAt,
        terminatedAt: state.terminatedAt,
        lifecycle: state.lifecycle,
        adapterCapabilities: state.adapterCapabilities ? cloneJsonObject(state.adapterCapabilities) : undefined,
        transport: cloneJsonObject(state.transport),
        mirrorToPi: state.mirrorToPi,
        sessionLabel: state.sessionLabel,
    };
}

export function toDapSessionDetails(state: ProxySessionState): DapSessionDetails {
    return {
        ...toDapSessionSummary(state),
        configuration: cloneJsonObject(state.configuration),
    };
}
