export interface BridgeEndpoint {
    transport: "socket" | "tcp";
    path?: string;
    host?: string;
    port?: number;
}

export interface BridgeStateFile {
    version: 1;
    endpoint: BridgeEndpoint;
    workspaceFolders: string[];
    updatedAt: string;
}

export interface ClientHelloFrame {
    kind: "hello";
    protocolVersion: 1;
    client: "pi-extension";
    cwd?: string;
}

export interface ServerHelloFrame {
    kind: "hello";
    protocolVersion: 1;
    server: "vscode-extension";
    capabilities: string[];
    workspaceFolders: string[];
}

export interface RequestFrame {
    kind: "request";
    id: string;
    method: string;
    params?: unknown;
}

export interface SuccessResponseFrame {
    kind: "response";
    id: string;
    ok: true;
    result: unknown;
}

export interface ErrorResponseFrame {
    kind: "response";
    id: string;
    ok: false;
    error: {
        code: string;
        message: string;
        data?: unknown;
    };
}

export interface EventFrame {
    kind: "event";
    event: string;
    params?: unknown;
}

export type InboundFrame = ClientHelloFrame | RequestFrame;
export type OutboundFrame = ServerHelloFrame | SuccessResponseFrame | ErrorResponseFrame | EventFrame;

export type {
    DapEventMessage,
    DapMirrorLeg,
    AnyDapProtocolMessage as DapProtocolMessage,
    DapProtocolMirrorEvent,
    DapRequestMessage,
    DapResponseMessage,
    DapSessionDetails,
    DapSessionSummary,
    ProxyLifecycleState
} from "./dap/types";

export interface EditorSetSelectionParams {
    path: string;
    startLine: number;
    startCharacter: number;
    endLine?: number;
    endCharacter?: number;
    reveal?: boolean;
}

export interface ExtensionsInstallParams {
    identifier: string;
}

export interface WorkspaceWriteTextParams {
    path: string;
    content?: string;
    save?: boolean;
    showDiff?: boolean;
}

export interface DapGetSessionParams {
    sessionId: string;
}

export interface DapRequestParams {
    sessionId: string;
    command: string;
    arguments?: unknown;
    timeoutMs?: number;
}

export interface DapStartDebuggingParams {
    folderPath?: string;
    name?: string;
    configuration?: Record<string, unknown>;
    parentSessionId?: string;
    noDebug?: boolean;
    suppressSaveBeforeStart?: boolean;
    lifecycleManagedByParent?: boolean;
    compact?: boolean;
}

export interface DapStopDebuggingParams {
    sessionId?: string;
}

export interface DapSubscribeParams {
    sessionId: string;
}

export interface DapUnsubscribeParams {
    sessionId: string;
}

export interface FormatDocumentParams {
    path: string;
    tabSize?: number;
    insertSpaces?: boolean;
    save?: boolean;
}

export interface ApplyCodeActionsParams {
    path: string;
    startLine?: number;
    startCharacter?: number;
    endLine?: number;
    endCharacter?: number;
    kind?: string;
    itemResolveCount?: number;
    maxActions?: number;
    onlyPreferred?: boolean;
    save?: boolean;
}

export interface DiagnosticsWaitParams {
    path?: string;
    quietMs?: number;
    pollMs?: number;
    timeoutMs?: number;
}

export interface TaskRunAndWaitParams {
    taskName: string;
    source?: string;
    timeoutMs?: number;
}

export type StructuredTestingFamily = "auto" | "generic" | "pytest" | "jest" | "vitest";

export interface StructuredTestingDetection {
    family: Exclude<StructuredTestingFamily, "auto">;
    label: string;
    confidence: number;
    reasons: string[];
    recommendedExtensions: string[];
}

export interface StructuredTestingExtensionRecommendation {
    id: string;
    family: Exclude<StructuredTestingFamily, "auto">;
    reason: string;
    installed: boolean;
}

export interface StructuredTestingItemSummary {
    id: string;
    label: string;
    description?: string;
    path?: string;
    relativePath?: string;
    busy: boolean;
    canResolveChildren: boolean;
}

export interface StructuredTestingState {
    enabled: boolean;
    controllerId: string;
    label: string;
    itemCount: number;
    configuredFamily: StructuredTestingFamily;
    effectiveFamily: Exclude<StructuredTestingFamily, "auto">;
    detections: StructuredTestingDetection[];
    recommendedExtensions: StructuredTestingExtensionRecommendation[];
    include: string[];
    exclude: string[];
    runConfigured: boolean;
    runCommand?: string;
    runArgs: string[];
    cwdTemplate?: string;
    lastRefreshAt?: string;
}

export type TestingAction =
    | "support"
    | "runAll"
    | "debugAll"
    | "runCurrentFile"
    | "debugCurrentFile"
    | "runAtCursor"
    | "debugAtCursor"
    | "refresh"
    | "cancel"
    | "clearResults"
    | "focusView"
    | "structuredState"
    | "structuredList"
    | "structuredRefresh"
    | "structuredRun"
    | "structuredDetect"
    | "structuredSetFamily"
    | "structuredInstallRecommendedExtensions";

export interface TestingExecuteParams {
    action: TestingAction;
    itemIds?: string[];
    family?: StructuredTestingFamily;
}

export interface ConfigurationGetParams {
    section?: string;
    scope?: {
        configurationTarget?: "global" | "workspace" | "workspaceFolder";
    };
}

export interface ConfigurationUpdateParams {
    section: string;
    value: unknown;
    configurationTarget?: "global" | "workspace" | "workspaceFolder";
}

export interface WorkspaceFindFilesParams {
    include?: string;
    exclude?: string;
    maxResults?: number;
}

export interface WorkspaceFindTextInFilesParams {
    query: string;
    include?: string;
    exclude?: string;
    maxResults?: number;
    caseSensitive?: boolean;
    wholeWord?: boolean;
    regex?: boolean;
}

export interface WorkspaceDeleteParams {
    path: string;
    recursive?: boolean;
    useTrash?: boolean;
}

export interface WorkspaceRenameParams {
    oldPath: string;
    newPath: string;
    overwrite?: boolean;
}

export interface CommandsExecuteParams {
    command: string;
    args?: unknown[];
}
