import type * as vscode from "vscode";

export type DapMessageType = "request" | "response" | "event";
export type ProxyLifecycleState = "created" | "initializing" | "running" | "terminated";
export type DapMirrorLeg =
    | "editor->proxy"
    | "proxy->adapter"
    | "adapter->proxy"
    | "proxy->editor"
    | "pi->proxy"
    | "proxy->pi";

export interface DapProtocolMessage {
    seq: number;
    type: DapMessageType;
}

export interface DapRequestMessage extends DapProtocolMessage {
    type: "request";
    command: string;
    arguments?: unknown;
}

export interface DapResponseMessage extends DapProtocolMessage {
    type: "response";
    request_seq: number;
    success: boolean;
    command: string;
    message?: string;
    body?: unknown;
}

export interface DapEventMessage extends DapProtocolMessage {
    type: "event";
    event: string;
    body?: unknown;
}

export type AnyDapProtocolMessage = DapRequestMessage | DapResponseMessage | DapEventMessage;

export interface ExecutableTransportConfig {
    kind: "executable";
    command: string;
    args: string[];
    env?: Record<string, string>;
    cwd?: string;
}

export interface TcpTransportConfig {
    kind: "tcp";
    host: string;
    port: number;
}

export interface PipeTransportConfig {
    kind: "pipe";
    path: string;
}

export type UpstreamTransportConfig = ExecutableTransportConfig | TcpTransportConfig | PipeTransportConfig;

export type ProxySessionTransportState =
    | {
        kind: "executable";
        command: string;
        args: string[];
        pid?: number;
        cwd?: string;
    }
    | {
        kind: "tcp";
        host: string;
        port: number;
    }
    | {
        kind: "pipe";
        path: string;
    };

export interface NormalizedPiProxyConfig {
    request: "launch" | "attach";
    name: string;
    upstreamTransport: UpstreamTransportConfig;
    dapArguments: Record<string, unknown>;
    mirrorToPi: boolean;
    sessionLabel?: string;
    logFile?: string;
}

interface PendingRequestBase {
    adapterSeq: number;
    command: string;
    issuedAt: number;
}

export interface PendingEditorRequest extends PendingRequestBase {
    origin: "editor";
    editorSeq: number;
}

export interface PendingPiRequest extends PendingRequestBase {
    origin: "pi";
    resolve: (response: DapResponseMessage) => void;
    reject: (error: Error) => void;
    timeoutHandle?: NodeJS.Timeout;
}

export interface PendingAdapterRequest extends PendingRequestBase {
    origin: "adapter";
    editorSeq: number;
}

export interface ProxySessionState {
    sessionId: string;
    vscodeSessionId: string;
    name: string;
    debugType: string;
    request: "launch" | "attach";
    workspaceFolder?: string;
    startedAt: string;
    terminatedAt?: string;
    lifecycle: ProxyLifecycleState;
    adapterCapabilities?: Record<string, unknown>;
    transport: ProxySessionTransportState;
    mirrorToPi: boolean;
    sessionLabel?: string;
    configuration: Record<string, unknown>;
    normalizedConfig: NormalizedPiProxyConfig;
    pendingEditorRequests: Map<number, PendingEditorRequest>;
    pendingPiRequests: Map<number, PendingPiRequest>;
    pendingAdapterRequests: Map<number, PendingAdapterRequest>;
    nextProxyToAdapterSeq: number;
    nextProxyToEditorSeq: number;
    lastError?: string;
}

export interface DapProtocolMirrorEvent {
    sessionId: string;
    timestamp: string;
    leg: DapMirrorLeg;
    message: AnyDapProtocolMessage;
}

export interface DapSessionSummary {
    sessionId: string;
    vscodeSessionId: string;
    name: string;
    type: string;
    request: "launch" | "attach";
    workspaceFolder?: string;
    startedAt: string;
    terminatedAt?: string;
    lifecycle: ProxyLifecycleState;
    adapterCapabilities?: Record<string, unknown>;
    transport: ProxySessionTransportState;
    mirrorToPi: boolean;
    sessionLabel?: string;
}

export interface DapSessionDetails extends DapSessionSummary {
    configuration: Record<string, unknown>;
}

export interface DapSessionController extends vscode.Disposable {
    requestFromPi(command: string, args?: unknown, timeoutMs?: number): Promise<DapResponseMessage>;
}

export interface DapSessionRecord {
    session: vscode.DebugSession;
    state: ProxySessionState;
    controller?: DapSessionController;
    subscribers: Set<string>;
}

export interface TransportExitInfo {
    code?: number;
    signal?: string;
}
