import { randomUUID } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import * as vscode from "vscode";
import { DapBridgeService } from "./dap/bridge-service";
import type {
    ApplyCodeActionsParams,
    BridgeEndpoint,
    BridgeStateFile,
    ClientHelloFrame,
    CommandsExecuteParams,
    ConfigurationGetParams,
    ConfigurationUpdateParams,
    DapGetSessionParams,
    DapRequestParams,
    DapStartDebuggingParams,
    DapStopDebuggingParams,
    DapSubscribeParams,
    DapUnsubscribeParams,
    DiagnosticsWaitParams,
    EditorSetSelectionParams,
    EventFrame,
    ExtensionsInstallParams,
    FormatDocumentParams,
    InboundFrame,
    OutboundFrame,
    RequestFrame,
    ServerHelloFrame,
    TaskRunAndWaitParams,
    TestingExecuteParams,
    WorkspaceDeleteParams,
    WorkspaceFindFilesParams,
    WorkspaceFindTextInFilesParams,
    WorkspaceRenameParams,
    WorkspaceWriteTextParams,
} from "./protocol";
import { StructuredTestingService } from "./testing/structured-service";

interface ClientConnection {
    id: string;
    socket: net.Socket;
    buffer: string;
    authenticated: boolean;
    cwd?: string;
}

const TESTING_COMMAND_BY_ACTION = {
    runAll: "testing.runAll",
    debugAll: "testing.debugAll",
    runCurrentFile: "testing.runCurrentFile",
    debugCurrentFile: "testing.debugCurrentFile",
    runAtCursor: "testing.runAtCursor",
    debugAtCursor: "testing.debugAtCursor",
    refresh: "testing.refreshTests",
    cancel: "testing.cancelRun",
    clearResults: "testing.clearTestResults",
    focusView: "workbench.view.testing.focus",
} as const;

type TestingCommandAction = Exclude<
    TestingExecuteParams["action"],
    | "support"
    | "structuredState"
    | "structuredList"
    | "structuredRefresh"
    | "structuredRun"
    | "structuredDetect"
    | "structuredSetFamily"
    | "structuredInstallRecommendedExtensions"
>;

const TESTING_ACTIONS_REQUIRING_ACTIVE_EDITOR = new Set<TestingCommandAction>([
    "runCurrentFile",
    "debugCurrentFile",
    "runAtCursor",
    "debugAtCursor",
]);

const PI_DIFF_SNAPSHOT_SCHEME = "pi-vscode-bridge-diff";
const MAX_DIFF_SNAPSHOTS = 100;

function fullDocumentRange(document: vscode.TextDocument): vscode.Range {
    const end = document.positionAt(document.getText().length);
    return new vscode.Range(new vscode.Position(0, 0), end);
}

function delay(ms: number): Promise<void> {
    return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function stableJson(value: unknown): string {
    return JSON.stringify(value);
}

function serializePosition(position: vscode.Position) {
    return { line: position.line, character: position.character };
}

function serializeRange(range: vscode.Range) {
    return {
        start: serializePosition(range.start),
        end: serializePosition(range.end),
    };
}

function serializeSelection(selection: vscode.Selection) {
    return {
        start: serializePosition(selection.start),
        end: serializePosition(selection.end),
    };
}

function hoverContentToString(value: unknown): string {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && "language" in value && "value" in value) {
        const marked = value as { language: string; value: string };
        return `\`\`\`${marked.language}\n${marked.value}\n\`\`\``;
    }
    if (value && typeof value === "object" && "value" in value) {
        const markdown = value as { value: string };
        return markdown.value;
    }
    return String(value);
}

function serializeLocationLike(value: vscode.Location | vscode.LocationLink) {
    if ("targetUri" in value) {
        return {
            kind: "locationLink",
            targetUri: value.targetUri.toString(),
            targetRange: serializeRange(value.targetRange),
            targetSelectionRange: value.targetSelectionRange ? serializeRange(value.targetSelectionRange) : undefined,
            originSelectionRange: value.originSelectionRange ? serializeRange(value.originSelectionRange) : undefined,
        };
    }

    return {
        kind: "location",
        uri: value.uri.toString(),
        range: serializeRange(value.range),
    };
}

function serializeDiagnostic(diagnostic: vscode.Diagnostic) {
    return {
        message: diagnostic.message,
        severity: diagnostic.severity,
        source: diagnostic.source,
        code: typeof diagnostic.code === "string" || typeof diagnostic.code === "number" ? diagnostic.code : diagnostic.code?.value,
        range: serializeRange(diagnostic.range),
    };
}

function serializeMarkdownString(value: string | vscode.MarkdownString | undefined): string | undefined {
    if (value === undefined) return undefined;
    return typeof value === "string" ? value : value.value;
}

function serializeCommand(command: vscode.Command | undefined) {
    if (!command) return undefined;
    return {
        title: command.title,
        command: command.command,
        arguments: command.arguments,
        tooltip: command.tooltip,
    };
}

function serializeTextEdit(edit: vscode.TextEdit) {
    return {
        range: serializeRange(edit.range),
        newText: edit.newText,
    };
}

function serializeWorkspaceEdit(edit: vscode.WorkspaceEdit | undefined) {
    if (!edit) return undefined;
    return {
        size: edit.size,
        entries: edit.entries().map(([uri, edits]) => ({
            uri: uri.toString(),
            edits: edits.map(serializeTextEdit),
        })),
    };
}

function serializeCompletionLabel(label: string | vscode.CompletionItemLabel) {
    return typeof label === "string"
        ? { label }
        : {
            label: label.label,
            detail: label.detail,
            description: label.description,
        };
}

function serializeCompletionItem(item: vscode.CompletionItem) {
    const insertText = typeof item.insertText === "string" ? item.insertText : item.insertText?.value;
    const range = item.range
        ? "inserting" in item.range
            ? {
                inserting: serializeRange(item.range.inserting),
                replacing: serializeRange(item.range.replacing),
            }
            : serializeRange(item.range)
        : undefined;
    return {
        label: serializeCompletionLabel(item.label),
        kind: item.kind,
        tags: item.tags,
        detail: item.detail,
        documentation: serializeMarkdownString(item.documentation),
        sortText: item.sortText,
        filterText: item.filterText,
        preselect: item.preselect,
        insertText,
        range,
        commitCharacters: item.commitCharacters,
        keepWhitespace: item.keepWhitespace,
        textEdit: item.textEdit ? serializeTextEdit(item.textEdit) : undefined,
        additionalTextEdits: item.additionalTextEdits?.map(serializeTextEdit),
        command: serializeCommand(item.command),
    };
}

function serializeCodeAction(action: vscode.Command | vscode.CodeAction) {
    if (action instanceof vscode.CodeAction) {
        return {
            type: "codeAction",
            title: action.title,
            kind: action.kind?.value,
            isPreferred: action.isPreferred,
            disabledReason: action.disabled?.reason,
            diagnostics: action.diagnostics?.map(serializeDiagnostic),
            edit: serializeWorkspaceEdit(action.edit),
            command: serializeCommand(action.command),
        };
    }

    return {
        type: "command",
        ...serializeCommand(action),
    };
}

function serializePrepareRenameResult(result: vscode.Range | { range: vscode.Range; placeholder: string }) {
    if (result instanceof vscode.Range) {
        return {
            range: serializeRange(result),
        };
    }

    return {
        range: serializeRange(result.range),
        placeholder: result.placeholder,
    };
}

function serializeCodeLens(lens: vscode.CodeLens) {
    return {
        range: serializeRange(lens.range),
        command: serializeCommand(lens.command),
        isResolved: lens.isResolved,
    };
}

function serializeInlayHintLabelPart(part: vscode.InlayHintLabelPart) {
    return {
        value: part.value,
        tooltip: serializeMarkdownString(part.tooltip),
        location: part.location
            ? {
                uri: part.location.uri.toString(),
                range: serializeRange(part.location.range),
            }
            : undefined,
        command: serializeCommand(part.command),
    };
}

function serializeInlayHint(hint: vscode.InlayHint) {
    return {
        position: serializePosition(hint.position),
        label: typeof hint.label === "string" ? hint.label : hint.label.map(serializeInlayHintLabelPart),
        tooltip: serializeMarkdownString(hint.tooltip),
        kind: hint.kind,
        textEdits: hint.textEdits?.map(serializeTextEdit),
        paddingLeft: hint.paddingLeft,
        paddingRight: hint.paddingRight,
    };
}

function serializeColor(color: vscode.Color) {
    return {
        red: color.red,
        green: color.green,
        blue: color.blue,
        alpha: color.alpha,
    };
}

function serializeColorInformation(info: vscode.ColorInformation) {
    return {
        range: serializeRange(info.range),
        color: serializeColor(info.color),
    };
}

function serializeColorPresentation(presentation: vscode.ColorPresentation) {
    return {
        label: presentation.label,
        textEdit: presentation.textEdit ? serializeTextEdit(presentation.textEdit) : undefined,
        additionalTextEdits: presentation.additionalTextEdits?.map(serializeTextEdit),
    };
}

function serializeDocumentHighlight(highlight: vscode.DocumentHighlight) {
    return {
        range: serializeRange(highlight.range),
        kind: highlight.kind,
    };
}

function serializeCallHierarchyItem(item: vscode.CallHierarchyItem) {
    const internal = item as vscode.CallHierarchyItem & { _sessionId?: string; _itemId?: string };
    return {
        _sessionId: internal._sessionId,
        _itemId: internal._itemId,
        name: item.name,
        kind: item.kind,
        tags: item.tags,
        detail: item.detail,
        uri: item.uri.toString(),
        range: serializeRange(item.range),
        selectionRange: serializeRange(item.selectionRange),
    };
}

function serializeCallHierarchyIncomingCall(call: vscode.CallHierarchyIncomingCall) {
    return {
        from: serializeCallHierarchyItem(call.from),
        fromRanges: call.fromRanges.map(serializeRange),
    };
}

function serializeCallHierarchyOutgoingCall(call: vscode.CallHierarchyOutgoingCall) {
    return {
        to: serializeCallHierarchyItem(call.to),
        fromRanges: call.fromRanges.map(serializeRange),
    };
}

function serializeTypeHierarchyItem(item: vscode.TypeHierarchyItem) {
    const internal = item as vscode.TypeHierarchyItem & { _sessionId?: string; _itemId?: string };
    return {
        _sessionId: internal._sessionId,
        _itemId: internal._itemId,
        name: item.name,
        kind: item.kind,
        tags: item.tags,
        detail: item.detail,
        uri: item.uri.toString(),
        range: serializeRange(item.range),
        selectionRange: serializeRange(item.selectionRange),
    };
}

function serializeSemanticTokensLegend(legend: vscode.SemanticTokensLegend | undefined) {
    if (!legend) return undefined;
    return {
        tokenTypes: [...legend.tokenTypes],
        tokenModifiers: [...legend.tokenModifiers],
    };
}

function serializeSemanticTokens(tokens: vscode.SemanticTokens | undefined) {
    if (!tokens) return undefined;
    return {
        resultId: tokens.resultId,
        data: Array.from(tokens.data),
        tokenCount: Math.floor(tokens.data.length / 5),
    };
}

function serializeInlineValue(value: vscode.InlineValue) {
    if (value instanceof vscode.InlineValueText) {
        return {
            kind: "text",
            range: serializeRange(value.range),
            text: value.text,
        };
    }
    if (value instanceof vscode.InlineValueVariableLookup) {
        return {
            kind: "variableLookup",
            range: serializeRange(value.range),
            variableName: value.variableName,
            caseSensitiveLookup: value.caseSensitiveLookup,
        };
    }
    return {
        kind: "evaluatableExpression",
        range: serializeRange(value.range),
        expression: value.expression,
    };
}

function deserializePosition(value: unknown): vscode.Position {
    if (!value || typeof value !== "object") throw new Error("Expected position object");
    const candidate = value as { line?: unknown; character?: unknown };
    if (typeof candidate.line !== "number" || typeof candidate.character !== "number") {
        throw new Error("Position must include numeric line and character fields");
    }
    return new vscode.Position(candidate.line, candidate.character);
}

function deserializeRange(value: unknown): vscode.Range {
    if (!value || typeof value !== "object") throw new Error("Expected range object");
    const candidate = value as { start?: unknown; end?: unknown };
    return new vscode.Range(deserializePosition(candidate.start), deserializePosition(candidate.end));
}

function deserializeColor(value: unknown): vscode.Color {
    if (!value || typeof value !== "object") throw new Error("Expected color object");
    const candidate = value as { red?: unknown; green?: unknown; blue?: unknown; alpha?: unknown };
    if (
        typeof candidate.red !== "number" ||
        typeof candidate.green !== "number" ||
        typeof candidate.blue !== "number" ||
        typeof candidate.alpha !== "number"
    ) {
        throw new Error("Color must include numeric red, green, blue, and alpha fields");
    }
    return new vscode.Color(candidate.red, candidate.green, candidate.blue, candidate.alpha);
}

function deserializeCallHierarchyItem(value: unknown): vscode.CallHierarchyItem {
    if (!value || typeof value !== "object") throw new Error("Expected call hierarchy item object");
    const candidate = value as {
        _sessionId?: unknown;
        _itemId?: unknown;
        name?: unknown;
        kind?: unknown;
        detail?: unknown;
        uri?: unknown;
        range?: unknown;
        selectionRange?: unknown;
        tags?: unknown;
    };
    if (typeof candidate.name !== "string" || typeof candidate.kind !== "number" || typeof candidate.uri !== "string") {
        throw new Error("Call hierarchy item must include string name, numeric kind, and string uri fields");
    }
    return {
        _sessionId: typeof candidate._sessionId === "string" ? candidate._sessionId : undefined,
        _itemId: typeof candidate._itemId === "string" ? candidate._itemId : undefined,
        name: candidate.name,
        kind: candidate.kind,
        detail: typeof candidate.detail === "string" ? candidate.detail : undefined,
        uri: vscode.Uri.parse(candidate.uri),
        range: deserializeRange(candidate.range),
        selectionRange: deserializeRange(candidate.selectionRange),
        tags: Array.isArray(candidate.tags) ? candidate.tags.filter((tag): tag is number => typeof tag === "number") : undefined,
    } as vscode.CallHierarchyItem;
}

function deserializeTypeHierarchyItem(value: unknown): vscode.TypeHierarchyItem {
    if (!value || typeof value !== "object") throw new Error("Expected type hierarchy item object");
    const candidate = value as {
        _sessionId?: unknown;
        _itemId?: unknown;
        name?: unknown;
        kind?: unknown;
        detail?: unknown;
        uri?: unknown;
        range?: unknown;
        selectionRange?: unknown;
        tags?: unknown;
    };
    if (typeof candidate.name !== "string" || typeof candidate.kind !== "number" || typeof candidate.uri !== "string") {
        throw new Error("Type hierarchy item must include string name, numeric kind, and string uri fields");
    }
    return {
        _sessionId: typeof candidate._sessionId === "string" ? candidate._sessionId : undefined,
        _itemId: typeof candidate._itemId === "string" ? candidate._itemId : undefined,
        name: candidate.name,
        kind: candidate.kind,
        detail: typeof candidate.detail === "string" ? candidate.detail : undefined,
        uri: vscode.Uri.parse(candidate.uri),
        range: deserializeRange(candidate.range),
        selectionRange: deserializeRange(candidate.selectionRange),
        tags: Array.isArray(candidate.tags) ? candidate.tags.filter((tag): tag is number => typeof tag === "number") : undefined,
    } as vscode.TypeHierarchyItem;
}

export class BridgeServer {
    private server: net.Server | null = null;
    private endpoint: BridgeEndpoint | null = null;

    private readonly clients = new Set<ClientConnection>();
    private readonly debugSessions = new Map<string, vscode.DebugSession>();
    private readonly disposables: vscode.Disposable[] = [];
    private readonly diffSnapshots = new Map<string, string>();
    private stateFiles: vscode.Uri[] = [];

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly dapBridge?: DapBridgeService,
        private readonly structuredTesting?: StructuredTestingService,
    ) {
        this.dapBridge?.setPublisher((event, params, targetClientIds) => {
            this.broadcast(event, params, targetClientIds);
        });
        this.structuredTesting?.setPublisher((event, params) => {
            this.broadcast(event, params);
        });
    }

    async start(): Promise<void> {
        if (this.server) return;

        this.endpoint = this.createEndpoint();
        if (process.platform !== "win32" && this.endpoint.path) {
            await rm(this.endpoint.path, { force: true }).catch(() => undefined);
        }

        this.server = net.createServer((socket) => this.attachClient(socket));
        const server = this.server;
        const endpoint = this.endpoint;
        await new Promise<void>((resolvePromise, rejectPromise) => {
            server.once("error", rejectPromise);
            if (endpoint.transport === "socket") {
                server.listen(endpoint.path!, () => resolvePromise());
            } else {
                server.listen(endpoint.port!, endpoint.host ?? "127.0.0.1", () => resolvePromise());
            }
        });

        await this.writeStateFiles();
        this.disposables.push(
            vscode.workspace.registerTextDocumentContentProvider(PI_DIFF_SNAPSHOT_SCHEME, {
                provideTextDocumentContent: (uri) => {
                    const snapshotId = this.getDiffSnapshotId(uri);
                    return snapshotId ? this.diffSnapshots.get(snapshotId) ?? "" : "";
                },
            }),
        );
        this.attachEventForwarders();
        if (vscode.debug.activeDebugSession) {
            this.debugSessions.set(vscode.debug.activeDebugSession.id, vscode.debug.activeDebugSession);
        }
    }

    async stop(): Promise<void> {
        for (const disposable of this.disposables.splice(0)) disposable.dispose();
        for (const client of this.clients) client.socket.destroy();
        this.clients.clear();

        await this.deleteStateFiles();

        if (this.server) {
            await new Promise<void>((resolvePromise) => this.server!.close(() => resolvePromise()));
            this.server = null;
        }

        if (process.platform !== "win32" && this.endpoint?.path) {
            await rm(this.endpoint.path, { force: true }).catch(() => undefined);
        }

        this.diffSnapshots.clear();
        this.endpoint = null;
    }

    private createEndpoint(): BridgeEndpoint {
        if (process.platform === "win32") {
            return { transport: "socket", path: `\\\\.\\pipe\\pi-vscode-bridge-${process.pid}` };
        }
        return { transport: "socket", path: join(tmpdir(), `pi-vscode-bridge-${process.pid}.sock`) };
    }

    private getCapabilities(): string[] {
        return [
            "bridge.ping",
            "workspace.getState",
            "workspace.statPath",
            "workspace.ensureDirectory",
            "workspace.readText",
            "workspace.writeText",
            "workspace.saveAll",
            "workspace.findFiles",
            "workspace.findTextInFiles",
            "workspace.delete",
            "workspace.rename",
            "extensions.listInstalled",
            "extensions.install",
            "editor.openFile",
            "editor.closeActive",
            "editor.saveActive",
            "editor.undo",
            "editor.redo",
            "editor.setSelection",
            "diagnostics.get",
            "diagnostics.waitForSettled",
            "configuration.get",
            "configuration.update",
            "commands.execute",
            "clipboard.readText",
            "clipboard.writeText",
            "env.openExternal",
            "languages.get",
            "commands.get",
            "language.definition",
            "language.references",
            "language.hover",
            "language.documentSymbols",
            "language.codeActions",
            "language.applyCodeActions",
            "language.formatDocument",
            "language.completion",
            "language.prepareRename",
            "language.rename",
            "language.codeLens",
            "language.inlayHints",
            "language.callHierarchyPrepare",
            "language.callHierarchyIncoming",
            "language.callHierarchyOutgoing",
            "language.typeHierarchyPrepare",
            "language.typeHierarchySupertypes",
            "language.typeHierarchySubtypes",
            "language.semanticTokens",
            "language.documentColors",
            "language.colorPresentations",
            "language.inlineValues",
            "debug.getState",
            "debug.customRequest",
            "tasks.list",
            "tasks.run",
            "tasks.runAndWait",
            "testing.execute",
            "dap.listSessions",
            "dap.getSession",
            "dap.request",
            "dap.startDebugging",
            "dap.stopDebugging",
            "dap.subscribe",
            "dap.unsubscribe",
        ];
    }

    private attachClient(socket: net.Socket): void {
        const client: ClientConnection = { id: randomUUID(), socket, buffer: "", authenticated: false };
        this.clients.add(client);

        socket.on("data", (chunk: Buffer | string) => {
            client.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
            while (true) {
                const newline = client.buffer.indexOf("\n");
                if (newline === -1) break;
                const rawLine = client.buffer.slice(0, newline);
                client.buffer = client.buffer.slice(newline + 1);
                const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
                if (!line.trim()) continue;
                let frame: InboundFrame;
                try {
                    frame = JSON.parse(line) as InboundFrame;
                } catch {
                    socket.destroy();
                    return;
                }
                void this.handleFrame(client, frame);
            }
        });

        socket.on("close", () => {
            this.clients.delete(client);
            this.dapBridge?.onClientDisconnected(client.id);
        });

        socket.on("error", () => {
            this.clients.delete(client);
            this.dapBridge?.onClientDisconnected(client.id);
        });
    }

    private async handleFrame(client: ClientConnection, frame: InboundFrame): Promise<void> {
        if (!client.authenticated) {
            if (frame.kind !== "hello") {
                client.socket.destroy();
                return;
            }
            await this.handleHello(client, frame);
            return;
        }

        if (frame.kind !== "request") return;
        await this.handleRequest(client, frame);
    }

    private async handleHello(client: ClientConnection, frame: ClientHelloFrame): Promise<void> {
        if (frame.protocolVersion !== 1) {
            client.socket.destroy();
            return;
        }

        client.authenticated = true;
        client.cwd = frame.cwd;

        const hello: ServerHelloFrame = {
            kind: "hello",
            protocolVersion: 1,
            server: "vscode-extension",
            capabilities: this.getCapabilities(),
            workspaceFolders: vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [],
        };
        this.send(client.socket, hello);
    }

    private async handleRequest(client: ClientConnection, frame: RequestFrame): Promise<void> {
        try {
            const result = await this.dispatch(client, frame.method, frame.params);
            this.send(client.socket, {
                kind: "response",
                id: frame.id,
                ok: true,
                result,
            });
        } catch (error) {
            this.send(client.socket, {
                kind: "response",
                id: frame.id,
                ok: false,
                error: {
                    code: "REQUEST_FAILED",
                    message: error instanceof Error ? error.message : String(error),
                },
            });
        }
    }

    private send(socket: net.Socket, frame: OutboundFrame): void {
        socket.write(`${JSON.stringify(frame)}\n`);
    }

    private broadcast(event: string, params?: unknown, targetClientIds?: string[]): void {
        const frame: EventFrame = { kind: "event", event, params };
        const targetSet = targetClientIds ? new Set(targetClientIds) : null;
        for (const client of this.clients) {
            if (!client.authenticated) continue;
            if (targetSet && !targetSet.has(client.id)) continue;
            this.send(client.socket, frame);
        }
    }

    private attachEventForwarders(): void {
        this.disposables.push(
            vscode.window.onDidChangeActiveTextEditor((editor) => {
                this.broadcast("workspace.activeEditorChanged", {
                    path: editor?.document.uri.scheme === "file" ? editor.document.uri.fsPath : null,
                    languageId: editor?.document.languageId ?? null,
                    isDirty: editor?.document.isDirty ?? false,
                });
            }),
            vscode.workspace.onDidChangeTextDocument((event) => {
                if (event.document.uri.scheme !== "file") return;
                this.broadcast("workspace.documentChanged", {
                    path: event.document.uri.fsPath,
                    isDirty: event.document.isDirty,
                    version: event.document.version,
                });
            }),
            vscode.languages.onDidChangeDiagnostics((event) => {
                this.broadcast("diagnostics.changed", {
                    uris: event.uris.map((uri) => uri.fsPath),
                });
            }),
            vscode.debug.onDidChangeActiveDebugSession((session) => {
                if (session) this.debugSessions.set(session.id, session);
                this.broadcast("debug.activeSessionChanged", {
                    activeSessionId: session?.id ?? null,
                    activeSessionName: session?.name ?? null,
                });
            }),
            vscode.debug.onDidStartDebugSession((session) => {
                this.debugSessions.set(session.id, session);
                this.broadcast("debug.sessionStarted", { id: session.id, name: session.name, type: session.type });
            }),
            vscode.debug.onDidTerminateDebugSession((session) => {
                this.debugSessions.delete(session.id);
                this.broadcast("debug.sessionTerminated", { id: session.id, name: session.name, type: session.type });
            }),
            vscode.workspace.onDidSaveTextDocument((document) => {
                if (document.uri.scheme !== "file") return;
                this.broadcast("workspace.documentSaved", {
                    path: document.uri.fsPath,
                    languageId: document.languageId,
                });
            }),
            vscode.workspace.onDidCreateFiles((event) => {
                this.broadcast("workspace.filesCreated", {
                    files: event.files.map((uri) => uri.fsPath),
                });
            }),
            vscode.workspace.onDidDeleteFiles((event) => {
                this.broadcast("workspace.filesDeleted", {
                    files: event.files.map((uri) => uri.fsPath),
                });
            }),
            vscode.workspace.onDidRenameFiles((event) => {
                this.broadcast("workspace.filesRenamed", {
                    renames: event.files.map((rename) => ({
                        oldPath: rename.oldUri.fsPath,
                        newPath: rename.newUri.fsPath,
                    })),
                });
            }),
            vscode.workspace.onDidChangeConfiguration((event) => {
                this.broadcast("workspace.configurationChanged", {});
            }),
            vscode.window.onDidChangeVisibleTextEditors((editors) => {
                this.broadcast("window.visibleEditorsChanged", {
                    editors: editors
                        .filter((editor) => editor.document.uri.scheme === "file")
                        .map((editor) => ({
                            path: editor.document.uri.fsPath,
                            languageId: editor.document.languageId,
                            isDirty: editor.document.isDirty,
                        })),
                });
            }),
            vscode.window.onDidChangeTextEditorSelection((event) => {
                if (event.textEditor.document.uri.scheme !== "file") return;
                this.broadcast("window.selectionChanged", {
                    path: event.textEditor.document.uri.fsPath,
                    selections: event.selections.map((selection) => ({
                        startLine: selection.start.line,
                        startCharacter: selection.start.character,
                        endLine: selection.end.line,
                        endCharacter: selection.end.character,
                    })),
                });
            }),
            vscode.debug.onDidChangeBreakpoints((event) => {
                this.broadcast("debug.breakpointsChanged", {
                    added: event.added.map((bp) => ({
                        id: bp.id,
                        enabled: bp.enabled,
                    })),
                    removed: event.removed.map((bp) => ({
                        id: bp.id,
                    })),
                    changed: event.changed.map((bp) => ({
                        id: bp.id,
                        enabled: bp.enabled,
                    })),
                });
            }),
            vscode.tasks.onDidStartTask((event) => {
                this.broadcast("tasks.taskStarted", {
                    taskName: event.execution.task.name,
                    source: event.execution.task.source,
                });
            }),
            vscode.tasks.onDidEndTask((event) => {
                this.broadcast("tasks.taskEnded", {
                    taskName: event.execution.task.name,
                    source: event.execution.task.source,
                });
            }),
        );
    }

    private async ensureBridgeGitignore(dir: vscode.Uri): Promise<void> {
        const file = vscode.Uri.joinPath(dir, ".gitignore");
        let existing = "";
        try {
            existing = Buffer.from(await vscode.workspace.fs.readFile(file)).toString("utf8");
        } catch {
            // Missing .pi/.gitignore is fine; create it below.
        }

        const lines = existing.split(/\r?\n/).map((line) => line.trim());
        if (lines.includes("vscode-bridge.json") || lines.includes("/vscode-bridge.json") || lines.includes("*")) return;
        const next = `${existing}${existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""}vscode-bridge.json\n`;
        await vscode.workspace.fs.writeFile(file, Buffer.from(next, "utf8"));
    }

    private async writeStateFiles(): Promise<void> {
        const folders = vscode.workspace.workspaceFolders ?? [];
        const state: BridgeStateFile = {
            version: 1,
            endpoint: this.endpoint!,
            workspaceFolders: folders.map((folder) => folder.uri.fsPath),
            updatedAt: new Date().toISOString(),
        };
        const bytes = Buffer.from(JSON.stringify(state, null, 2), "utf8");
        this.stateFiles = [];

        for (const folder of folders) {
            const dir = vscode.Uri.joinPath(folder.uri, ".pi");
            const file = vscode.Uri.joinPath(dir, "vscode-bridge.json");
            await vscode.workspace.fs.createDirectory(dir);
            await this.ensureBridgeGitignore(dir);
            await vscode.workspace.fs.writeFile(file, bytes);
            await chmod(file.fsPath, 0o600).catch(() => undefined);
            this.stateFiles.push(file);
        }
    }

    private async deleteStateFiles(): Promise<void> {
        for (const file of this.stateFiles) {
            try {
                await vscode.workspace.fs.delete(file, { useTrash: false });
            } catch {
                // ignore
            }
        }
        this.stateFiles = [];
    }

    private toAbsolutePath(input: string): string {
        const normalizedInput = input.startsWith("@") ? input.slice(1) : input;
        if (isAbsolute(normalizedInput)) return normalizedInput;
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!root) throw new Error(`Relative path requires an open workspace folder: ${input}`);
        return resolve(root, normalizedInput);
    }

    private toFileUri(input: string): vscode.Uri {
        return vscode.Uri.file(this.toAbsolutePath(input));
    }

    private findOpenTextDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
        return vscode.workspace.textDocuments.find((document) => document.uri.scheme === "file" && document.uri.fsPath === uri.fsPath);
    }

    private async openExistingTextDocument(uri: vscode.Uri): Promise<vscode.TextDocument> {
        const existing = this.findOpenTextDocument(uri);
        if (existing) return existing;
        return await vscode.workspace.openTextDocument(uri);
    }

    private async replaceDocumentContents(document: vscode.TextDocument, content: string): Promise<void> {
        const visibleEditor = vscode.window.visibleTextEditors.find(
            (editor) => editor.document.uri.scheme === "file" && editor.document.uri.fsPath === document.uri.fsPath,
        );

        if (visibleEditor) {
            const applied = await visibleEditor.edit((editBuilder) => {
                editBuilder.replace(fullDocumentRange(document), content);
            });
            if (!applied) throw new Error(`Failed to apply visible editor edit for ${document.uri.fsPath}`);
            return;
        }

        const edit = new vscode.WorkspaceEdit();
        edit.replace(document.uri, fullDocumentRange(document), content);
        const applied = await vscode.workspace.applyEdit(edit);
        if (!applied) throw new Error(`Failed to apply edit for ${document.uri.fsPath}`);
    }

    private getDiffSnapshotId(uri: vscode.Uri): string | undefined {
        const segments = uri.path.split("/").filter(Boolean);
        return segments.length > 0 ? segments[0] : undefined;
    }

    private rememberDiffSnapshot(path: string, content: string): vscode.Uri {
        const snapshotId = randomUUID();
        this.diffSnapshots.set(snapshotId, content);
        while (this.diffSnapshots.size > MAX_DIFF_SNAPSHOTS) {
            const oldestSnapshotId = this.diffSnapshots.keys().next().value;
            if (!oldestSnapshotId) break;
            this.diffSnapshots.delete(oldestSnapshotId);
        }
        return vscode.Uri.from({
            scheme: PI_DIFF_SNAPSHOT_SCHEME,
            path: `/${snapshotId}/${basename(path)}`,
        });
    }

    private isDiffDisplayEnabled(): boolean {
        return vscode.workspace.getConfiguration("piVscodeBridge").get<boolean>("editing.showDiff", true);
    }

    private async readCurrentText(uri: vscode.Uri): Promise<string> {
        const existing = this.findOpenTextDocument(uri);
        if (existing) return existing.getText();
        try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            return Buffer.from(bytes).toString("utf8");
        } catch (error) {
            if (error instanceof vscode.FileSystemError && error.code === "FileNotFound") return "";
            throw error;
        }
    }

    private async maybeShowDiff(beforePath: string, beforeContent: string, document: vscode.TextDocument, requested: boolean) {
        if (!requested || !this.isDiffDisplayEnabled()) {
            return { shown: false };
        }

        const afterContent = document.getText();
        if (beforeContent === afterContent) {
            return { shown: false };
        }

        try {
            const beforeUri = this.rememberDiffSnapshot(beforePath, beforeContent);
            await vscode.commands.executeCommand(
                "vscode.diff",
                beforeUri,
                document.uri,
                `Pi changes: ${basename(document.uri.fsPath)}`,
                { preview: false },
            );
            return { shown: true };
        } catch (error) {
            return {
                shown: false,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    private async dispatch(client: ClientConnection, method: string, params: any): Promise<unknown> {
        switch (method) {
            case "bridge.ping":
                return {
                    name: "pi-vscode-bridge",
                    workspaceFolders: vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [],
                    capabilities: this.getCapabilities(),
                };
            case "workspace.getState":
                return this.getWorkspaceState();
            case "workspace.statPath":
                return await this.statPath(String(params.path));
            case "workspace.ensureDirectory":
                return await this.ensureDirectory(String(params.path));
            case "workspace.readText":
                return await this.readText(String(params.path));
            case "workspace.writeText": {
                const writeParams = params as WorkspaceWriteTextParams;
                return await this.writeText(
                    String(writeParams.path),
                    String(writeParams.content ?? ""),
                    Boolean(writeParams.save),
                    writeParams.showDiff !== false,
                );
            }
            case "workspace.saveAll":
                return await this.saveAll();
            case "extensions.listInstalled":
                return this.listInstalledExtensions();
            case "extensions.install":
                return await this.installExtension(params as ExtensionsInstallParams);
            case "editor.openFile":
                return await this.openFile(String(params.path), Boolean(params?.preserveFocus));
            case "editor.setSelection":
                return await this.setEditorSelection(params as EditorSetSelectionParams);
            case "editor.closeActive":
                return await this.closeActiveEditor();
            case "editor.saveActive":
                return await this.saveActiveEditor();
            case "editor.undo":
                return await this.undoActiveEditor();
            case "editor.redo":
                return await this.redoActiveEditor();
            case "diagnostics.get":
                return await this.getDiagnostics(typeof params?.path === "string" ? params.path : undefined);
            case "diagnostics.waitForSettled":
                return await this.waitForDiagnostics(params as DiagnosticsWaitParams);
            case "workspace.findFiles":
                return await this.findFiles(params as WorkspaceFindFilesParams);
            case "workspace.findTextInFiles":
                return await this.findTextInFiles(params as WorkspaceFindTextInFilesParams);
            case "workspace.delete":
                return await this.deletePath(params as WorkspaceDeleteParams);
            case "workspace.rename":
                return await this.renamePath(params as WorkspaceRenameParams);
            case "configuration.get":
                return await this.getConfiguration(params as ConfigurationGetParams);
            case "configuration.update":
                return await this.updateConfiguration(params as ConfigurationUpdateParams);
            case "commands.execute":
                return await this.executeCommand(params as CommandsExecuteParams);
            case "clipboard.readText":
                return await this.readClipboard();
            case "clipboard.writeText":
                return await this.writeClipboard(params as { text: string });
            case "env.openExternal":
                return await this.openExternal(params as { url: string });
            case "languages.get":
                return await this.getLanguages();
            case "commands.get":
                return await this.getCommands();
            case "language.definition":
                return await this.executeDefinition(params);
            case "language.references":
                return await this.executeReferences(params);
            case "language.hover":
                return await this.executeHover(params);
            case "language.documentSymbols":
                return await this.executeDocumentSymbols(params);
            case "language.codeActions":
                return await this.executeCodeActions(params);
            case "language.applyCodeActions":
                return await this.applyCodeActions(params as ApplyCodeActionsParams);
            case "language.formatDocument":
                return await this.formatDocument(params as FormatDocumentParams);
            case "language.completion":
                return await this.executeCompletion(params);
            case "language.prepareRename":
                return await this.executePrepareRename(params);
            case "language.rename":
                return await this.executeRename(params);
            case "language.codeLens":
                return await this.executeCodeLens(params);
            case "language.inlayHints":
                return await this.executeInlayHints(params);
            case "language.callHierarchyPrepare":
                return await this.executeCallHierarchyPrepare(params);
            case "language.callHierarchyIncoming":
                return await this.executeCallHierarchyIncoming(params);
            case "language.callHierarchyOutgoing":
                return await this.executeCallHierarchyOutgoing(params);
            case "language.typeHierarchyPrepare":
                return await this.executeTypeHierarchyPrepare(params);
            case "language.typeHierarchySupertypes":
                return await this.executeTypeHierarchySupertypes(params);
            case "language.typeHierarchySubtypes":
                return await this.executeTypeHierarchySubtypes(params);
            case "language.semanticTokens":
                return await this.executeSemanticTokens(params);
            case "language.documentColors":
                return await this.executeDocumentColors(params);
            case "language.colorPresentations":
                return await this.executeColorPresentations(params);
            case "language.inlineValues":
                return await this.executeInlineValues(params);
            case "debug.getState":
                return this.getDebugState();
            case "debug.customRequest":
                return await this.debugCustomRequest(params);
            case "tasks.list":
                return await this.listTasks();
            case "tasks.run":
                return await this.runTask(params);
            case "tasks.runAndWait":
                return await this.runTaskAndWait(params as TaskRunAndWaitParams);
            case "testing.execute":
                return await this.executeTesting(params as TestingExecuteParams);
            case "dap.listSessions":
                if (!this.dapBridge) throw new Error("DAP bridge service is not available");
                return this.dapBridge.listSessions();
            case "dap.getSession":
                if (!this.dapBridge) throw new Error("DAP bridge service is not available");
                return this.dapBridge.getSession(params as DapGetSessionParams);
            case "dap.request":
                if (!this.dapBridge) throw new Error("DAP bridge service is not available");
                return await this.dapBridge.request(client.id, params as DapRequestParams);
            case "dap.startDebugging":
                if (!this.dapBridge) throw new Error("DAP bridge service is not available");
                return await this.dapBridge.startDebugging(params as DapStartDebuggingParams);
            case "dap.stopDebugging":
                if (!this.dapBridge) throw new Error("DAP bridge service is not available");
                return await this.dapBridge.stopDebugging((params ?? {}) as DapStopDebuggingParams);
            case "dap.subscribe":
                if (!this.dapBridge) throw new Error("DAP bridge service is not available");
                return this.dapBridge.subscribe(client.id, params as DapSubscribeParams);
            case "dap.unsubscribe":
                if (!this.dapBridge) throw new Error("DAP bridge service is not available");
                return this.dapBridge.unsubscribe(client.id, params as DapUnsubscribeParams);
            default:
                throw new Error(`Unknown bridge method: ${method}`);
        }
    }

    private serializeEditorState(editor: vscode.TextEditor | undefined) {
        return editor && editor.document.uri.scheme === "file"
            ? {
                path: editor.document.uri.fsPath,
                languageId: editor.document.languageId,
                isDirty: editor.document.isDirty,
                version: editor.document.version,
                selections: editor.selections.map(serializeSelection),
            }
            : null;
    }

    private getWorkspaceState() {
        const activeEditor = vscode.window.activeTextEditor;
        return {
            workspaceFolders: vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [],
            activeEditor: this.serializeEditorState(activeEditor),
            dirtyDocuments: vscode.workspace.textDocuments
                .filter((document) => document.uri.scheme === "file" && document.isDirty)
                .map((document) => ({
                    path: document.uri.fsPath,
                    languageId: document.languageId,
                })),
        };
    }

    private async statPath(path: string) {
        const uri = this.toFileUri(path);
        const existing = this.findOpenTextDocument(uri);
        if (existing) {
            return { path: uri.fsPath, exists: true, isDirty: existing.isDirty };
        }
        const stat = await vscode.workspace.fs.stat(uri);
        return { path: uri.fsPath, exists: true, type: stat.type, size: stat.size };
    }

    private async ensureDirectory(path: string) {
        const uri = this.toFileUri(path);
        await vscode.workspace.fs.createDirectory(uri);
        return { path: uri.fsPath };
    }

    private async readText(path: string) {
        const uri = this.toFileUri(path);
        const document = await this.openExistingTextDocument(uri);
        return {
            path: document.uri.fsPath,
            uri: document.uri.toString(),
            languageId: document.languageId,
            isDirty: document.isDirty,
            version: document.version,
            content: document.getText(),
        };
    }

    private async writeText(path: string, content: string, save: boolean, showDiff: boolean) {
        const uri = this.toFileUri(path);
        const beforeContent = showDiff ? await this.readCurrentText(uri) : "";
        const existing = this.findOpenTextDocument(uri);
        if (existing) {
            await this.replaceDocumentContents(existing, content);
            if (save && existing.isDirty) await existing.save();
            const diff = await this.maybeShowDiff(existing.uri.fsPath, beforeContent, existing, showDiff);
            return {
                path: existing.uri.fsPath,
                saved: save ? !existing.isDirty : false,
                via: "open-document",
                diff,
            };
        }

        await vscode.workspace.fs.createDirectory(vscode.Uri.file(dirname(uri.fsPath)));
        await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
        const opened = await vscode.workspace.openTextDocument(uri);
        if (save && opened.isDirty) await opened.save();
        const diff = await this.maybeShowDiff(uri.fsPath, beforeContent, opened, showDiff);
        return {
            path: uri.fsPath,
            saved: true,
            via: "workspace.fs",
            diff,
        };
    }

    private async saveAll() {
        const dirtyBefore = vscode.workspace.textDocuments
            .filter((document) => document.uri.scheme === "file" && document.isDirty)
            .map((document) => document.uri.fsPath);
        const saved = await vscode.workspace.saveAll(false);
        const dirtyAfter = vscode.workspace.textDocuments
            .filter((document) => document.uri.scheme === "file" && document.isDirty)
            .map((document) => document.uri.fsPath);
        return { saved, dirtyBefore, dirtyAfter };
    }

    private listInstalledExtensions() {
        return {
            extensions: vscode.extensions.all
                .map((extension) => ({
                    id: extension.id,
                    isActive: extension.isActive,
                    extensionUri: extension.extensionUri.toString(),
                    extensionKind: extension.extensionKind,
                    packageJSON: {
                        name: extension.packageJSON?.name,
                        displayName: extension.packageJSON?.displayName,
                        publisher: extension.packageJSON?.publisher,
                        version: extension.packageJSON?.version,
                        description: extension.packageJSON?.description,
                        categories: extension.packageJSON?.categories,
                    },
                }))
                .sort((a, b) => a.id.localeCompare(b.id)),
        };
    }

    private async installExtension(params: ExtensionsInstallParams) {
        const identifier = params?.identifier?.trim();
        if (!identifier) {
            throw new Error("extensions.install requires a non-empty identifier");
        }

        let target: string | vscode.Uri = identifier;
        if (identifier.startsWith("file:")) {
            target = vscode.Uri.parse(identifier);
        } else if (identifier.endsWith(".vsix") || identifier.includes("/") || identifier.includes("\\")) {
            target = vscode.Uri.file(this.toAbsolutePath(identifier));
        }

        await vscode.commands.executeCommand("workbench.extensions.installExtension", target);
        return {
            installed: true,
            identifier,
            target: typeof target === "string" ? target : target.toString(),
        };
    }

    private async openFile(path: string, preserveFocus: boolean) {
        const uri = this.toFileUri(path);
        const document = await this.openExistingTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document, { preview: false, preserveFocus });
        return {
            action: "open",
            openedEditor: this.serializeEditorState(editor),
            activeEditor: this.serializeEditorState(vscode.window.activeTextEditor),
        };
    }

    private async setEditorSelection(params: EditorSetSelectionParams) {
        const uri = this.toFileUri(params.path);
        const document = await this.openExistingTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
        const start = new vscode.Position(params.startLine, params.startCharacter);
        const end = new vscode.Position(params.endLine ?? params.startLine, params.endCharacter ?? params.startCharacter);
        const selection = new vscode.Selection(start, end);
        editor.selection = selection;
        editor.selections = [selection];
        if (params.reveal !== false) {
            editor.revealRange(new vscode.Range(selection.start, selection.end), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        }
        return {
            action: "setSelection",
            path: editor.document.uri.fsPath,
            selection: serializeSelection(selection),
            activeEditor: this.serializeEditorState(vscode.window.activeTextEditor),
        };
    }

    private async closeActiveEditor() {
        const before = this.serializeEditorState(vscode.window.activeTextEditor);
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        return {
            action: "closeActive",
            closedEditor: before,
            activeEditor: this.serializeEditorState(vscode.window.activeTextEditor),
        };
    }

    private async saveActiveEditor() {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== "file") {
            throw new Error("No active file editor to save");
        }
        const saved = await editor.document.save();
        return {
            action: "saveActive",
            saved,
            activeEditor: this.serializeEditorState(vscode.window.activeTextEditor),
        };
    }

    private async undoActiveEditor() {
        await vscode.commands.executeCommand("undo");
        return {
            action: "undo",
            activeEditor: this.serializeEditorState(vscode.window.activeTextEditor),
        };
    }

    private async redoActiveEditor() {
        await vscode.commands.executeCommand("redo");
        return {
            action: "redo",
            activeEditor: this.serializeEditorState(vscode.window.activeTextEditor),
        };
    }

    private async getDiagnostics(path?: string) {
        if (path) {
            const uri = this.toFileUri(path);
            return {
                diagnostics: [
                    {
                        path: uri.fsPath,
                        diagnostics: vscode.languages.getDiagnostics(uri).map(serializeDiagnostic),
                    },
                ],
            };
        }

        return {
            diagnostics: vscode.languages.getDiagnostics().map(([uri, diagnostics]) => ({
                path: uri.fsPath,
                diagnostics: diagnostics.map(serializeDiagnostic),
            })),
        };
    }

    private async waitForDiagnostics(params: DiagnosticsWaitParams) {
        const quietMs = Math.max(0, params?.quietMs ?? 500);
        const pollMs = Math.max(50, params?.pollMs ?? 200);
        const timeoutMs = Math.max(pollMs, params?.timeoutMs ?? 5000);
        const startedAt = Date.now();
        let last = stableJson(await this.getDiagnostics(typeof params?.path === "string" ? params.path : undefined));
        let stableSince = Date.now();

        while (Date.now() - startedAt < timeoutMs) {
            await delay(pollMs);
            const next = stableJson(await this.getDiagnostics(typeof params?.path === "string" ? params.path : undefined));
            if (next === last) {
                if (Date.now() - stableSince >= quietMs) {
                    return {
                        settled: true,
                        durationMs: Date.now() - startedAt,
                        ...(await this.getDiagnostics(typeof params?.path === "string" ? params.path : undefined)),
                    };
                }
                continue;
            }
            last = next;
            stableSince = Date.now();
        }

        return {
            settled: false,
            durationMs: Date.now() - startedAt,
            ...(await this.getDiagnostics(typeof params?.path === "string" ? params.path : undefined)),
        };
    }

    private async findFiles(params: WorkspaceFindFilesParams) {
        const include = params.include ? new vscode.RelativePattern(vscode.workspace.workspaceFolders?.[0] ?? "", params.include) : undefined;
        const exclude = params.exclude ?? "**/node_modules/**,**/.git/**";
        const maxResults = params.maxResults ?? 1000;
        const uris = await vscode.workspace.findFiles(include ?? "**/*", exclude, maxResults);
        return {
            files: uris.map((uri) => uri.fsPath),
            count: uris.length,
            truncated: uris.length >= maxResults,
        };
    }

    private async findTextInFiles(params: WorkspaceFindTextInFilesParams) {
        const maxResults = params.maxResults ?? 100;
        const results: Array<{
            path: string;
            line: number;
            character: number;
            text: string;
            lineText: string;
        }> = [];
        try {
            // Use vscode.workspace.findTextInFiles if available
            if (typeof (vscode.workspace as any).findTextInFiles === "function") {
                await (vscode.workspace as any).findTextInFiles(
                    {
                        pattern: params.query,
                        isCaseSensitive: params.caseSensitive ?? false,
                        isWordMatch: params.wholeWord ?? false,
                        isRegExp: params.regex ?? false,
                    },
                    {
                        include: params.include ?? "**/*",
                        exclude: params.exclude ?? "**/node_modules/**,**/.git/**",
                        maxResults,
                    },
                    (result: any) => {
                        const uri: vscode.Uri = result.uri;
                        for (const range of result.ranges ?? []) {
                            if (results.length >= maxResults) return;
                            results.push({
                                path: uri.fsPath,
                                line: range.startLineNumber != null ? range.startLineNumber - 1 : 0,
                                character: range.startColumn != null ? range.startColumn - 1 : 0,
                                text: params.query,
                                lineText: range.preview?.text ?? range.preview ?? "",
                            });
                        }
                    },
                );
            }
        } catch {
            // findTextInFiles not available in this VS Code version
        }
        return { results, count: results.length, truncated: results.length >= maxResults };
    }

    private async deletePath(params: WorkspaceDeleteParams) {
        const uri = this.toFileUri(params.path);
        const options: { recursive: boolean; useTrash: boolean } = {
            recursive: params.recursive ?? false,
            useTrash: params.useTrash ?? true,
        };
        await vscode.workspace.fs.delete(uri, options);
        return { deleted: true, path: uri.fsPath };
    }

    private async renamePath(params: WorkspaceRenameParams) {
        const oldUri = this.toFileUri(params.oldPath);
        const newUri = this.toFileUri(params.newPath);
        const options: { overwrite: boolean } = { overwrite: params.overwrite ?? false };
        await vscode.workspace.fs.rename(oldUri, newUri, options);
        return { renamed: true, oldPath: oldUri.fsPath, newPath: newUri.fsPath };
    }

    private async getConfiguration(params: ConfigurationGetParams) {
        const section = params.section;
        const config = vscode.workspace.getConfiguration(section ? section.includes(".") ? section.split(".")[0] : section : undefined);
        if (!section) {
            const all: Record<string, unknown> = {};
            for (const key of config.keys ?? []) {
                all[key] = config.get(key);
            }
            return { section: "", values: all };
        }
        const dotIndex = section.indexOf(".");
        const key = dotIndex >= 0 ? section.slice(dotIndex + 1) : section;
        const value = config.get(key);
        const inspected = config.inspect(key);
        return {
            section,
            value,
            defaultValue: inspected?.defaultValue,
            globalValue: inspected?.globalValue,
            workspaceValue: inspected?.workspaceValue,
            workspaceFolderValue: inspected?.workspaceFolderValue,
        };
    }

    private async updateConfiguration(params: ConfigurationUpdateParams) {
        const section = params.section;
        const dotIndex = section.indexOf(".");
        const configSection = dotIndex >= 0 ? section.slice(0, dotIndex) : undefined;
        const key = dotIndex >= 0 ? section.slice(dotIndex + 1) : section;
        const config = vscode.workspace.getConfiguration(configSection);
        let target: vscode.ConfigurationTarget;
        switch (params.configurationTarget) {
            case "global":
                target = vscode.ConfigurationTarget.Global;
                break;
            case "workspaceFolder":
                target = vscode.ConfigurationTarget.WorkspaceFolder;
                break;
            default:
                target = vscode.ConfigurationTarget.Workspace;
        }
        await config.update(key, params.value, target);
        return { updated: true, section, target: params.configurationTarget ?? "workspace" };
    }

    private async executeCommand(params: CommandsExecuteParams) {
        const args = Array.isArray(params.args) ? params.args : [];
        const result = await vscode.commands.executeCommand(params.command, ...args);
        return { executed: true, command: params.command, result: stableJson(result) };
    }

    private async readClipboard() {
        const text = await vscode.env.clipboard.readText();
        return { text };
    }

    private async writeClipboard(params: { text: string }) {
        await vscode.env.clipboard.writeText(params.text ?? "");
        return { written: true };
    }

    private async openExternal(params: { url: string }) {
        const uri = vscode.Uri.parse(params.url ?? "");
        const opened = await vscode.env.openExternal(uri);
        return { opened };
    }

    private async getLanguages() {
        const languages = await vscode.languages.getLanguages();
        return { languages };
    }

    private async getCommands() {
        const commands = await vscode.commands.getCommands();
        return { commands };
    }

    private async positionParamsToDocument(params: { path: string; line: number; character: number }) {
        const document = await this.openExistingTextDocument(this.toFileUri(params.path));
        const position = new vscode.Position(params.line, params.character);
        return { document, position };
    }

    private rangeParamsToRange(params: {
        startLine: number;
        startCharacter: number;
        endLine: number;
        endCharacter: number;
    }) {
        return new vscode.Range(
            new vscode.Position(params.startLine, params.startCharacter),
            new vscode.Position(params.endLine, params.endCharacter),
        );
    }

    private async executeDefinition(params: { path: string; line: number; character: number }) {
        const { document, position } = await this.positionParamsToDocument(params);
        const locations =
            (await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
                "vscode.executeDefinitionProvider",
                document.uri,
                position,
            )) ?? [];
        return { locations: locations.map(serializeLocationLike) };
    }

    private async executeReferences(params: { path: string; line: number; character: number }) {
        const { document, position } = await this.positionParamsToDocument(params);
        const locations =
            (await vscode.commands.executeCommand<vscode.Location[]>(
                "vscode.executeReferenceProvider",
                document.uri,
                position,
            )) ?? [];
        return {
            locations: locations.map((location) => ({ uri: location.uri.toString(), range: serializeRange(location.range) })),
        };
    }

    private async executeHover(params: { path: string; line: number; character: number }) {
        const { document, position } = await this.positionParamsToDocument(params);
        const hovers =
            (await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", document.uri, position)) ?? [];
        return {
            hovers: hovers.map((hover) => ({
                contents: (Array.isArray(hover.contents) ? hover.contents : [hover.contents]).map(hoverContentToString),
                range: hover.range ? serializeRange(hover.range) : undefined,
            })),
        };
    }

    private async executeDocumentSymbols(params: { path: string }) {
        const document = await this.openExistingTextDocument(this.toFileUri(params.path));
        const symbols =
            (await vscode.commands.executeCommand<(vscode.SymbolInformation | vscode.DocumentSymbol)[]>(
                "vscode.executeDocumentSymbolProvider",
                document.uri,
            )) ?? [];
        return {
            symbols: symbols.map((symbol) => {
                if ("location" in symbol) {
                    return {
                        kind: "symbolInformation",
                        name: symbol.name,
                        containerName: symbol.containerName,
                        symbolKind: symbol.kind,
                        uri: symbol.location.uri.toString(),
                        range: serializeRange(symbol.location.range),
                    };
                }
                return {
                    kind: "documentSymbol",
                    name: symbol.name,
                    detail: symbol.detail,
                    symbolKind: symbol.kind,
                    range: serializeRange(symbol.range),
                    selectionRange: serializeRange(symbol.selectionRange),
                };
            }),
        };
    }

    private async executeCodeActions(params: {
        path: string;
        startLine: number;
        startCharacter: number;
        endLine: number;
        endCharacter: number;
        kind?: string;
        itemResolveCount?: number;
    }) {
        const document = await this.openExistingTextDocument(this.toFileUri(params.path));
        const range = this.rangeParamsToRange(params);
        const actions =
            (await vscode.commands.executeCommand<Array<vscode.Command | vscode.CodeAction>>(
                "vscode.executeCodeActionProvider",
                document.uri,
                range,
                params.kind,
                params.itemResolveCount,
            )) ?? [];
        return {
            actions: actions.map(serializeCodeAction),
        };
    }

    private async formatDocument(params: FormatDocumentParams) {
        if (!params?.path) throw new Error("language.formatDocument requires path");
        const document = await this.openExistingTextDocument(this.toFileUri(params.path));
        const beforeContent = document.getText();
        const options: vscode.FormattingOptions = {
            tabSize: typeof params.tabSize === "number" ? params.tabSize : 4,
            insertSpaces: typeof params.insertSpaces === "boolean" ? params.insertSpaces : true,
        };
        const edits =
            (await vscode.commands.executeCommand<vscode.TextEdit[]>("vscode.executeFormatDocumentProvider", document.uri, options)) ?? [];
        let applied = false;
        if (edits.length > 0) {
            const workspaceEdit = new vscode.WorkspaceEdit();
            for (const edit of edits) workspaceEdit.replace(document.uri, edit.range, edit.newText);
            applied = await vscode.workspace.applyEdit(workspaceEdit);
            if (!applied) throw new Error(`Failed to apply format edits for ${document.uri.fsPath}`);
        }
        const shouldSave = params.save !== false;
        const saved = shouldSave && document.isDirty ? await document.save() : false;
        const diff = await this.maybeShowDiff(document.uri.fsPath, beforeContent, document, true);
        return {
            path: document.uri.fsPath,
            languageId: document.languageId,
            editCount: edits.length,
            applied,
            saved,
            isDirty: document.isDirty,
            diff,
        };
    }

    private async applyCodeActions(params: ApplyCodeActionsParams) {
        if (!params?.path) throw new Error("language.applyCodeActions requires path");
        const document = await this.openExistingTextDocument(this.toFileUri(params.path));
        const beforeContent = document.getText();
        const hasExplicitRange =
            typeof params.startLine === "number" ||
            typeof params.startCharacter === "number" ||
            typeof params.endLine === "number" ||
            typeof params.endCharacter === "number";
        const range = hasExplicitRange
            ? this.rangeParamsToRange({
                startLine: params.startLine ?? 0,
                startCharacter: params.startCharacter ?? 0,
                endLine: params.endLine ?? document.lineCount - 1,
                endCharacter: params.endCharacter ?? document.lineAt(Math.max(0, document.lineCount - 1)).text.length,
            })
            : fullDocumentRange(document);
        const actions =
            (await vscode.commands.executeCommand<Array<vscode.Command | vscode.CodeAction>>(
                "vscode.executeCodeActionProvider",
                document.uri,
                range,
                params.kind,
                params.itemResolveCount ?? 100,
            )) ?? [];

        let considered = 0;
        let appliedEdits = 0;
        let executedCommands = 0;
        const appliedActions: string[] = [];
        const skippedActions: Array<{ title?: string; reason: string }> = [];
        const maxActions = Math.max(1, params.maxActions ?? 50);

        for (const action of actions) {
            if (considered >= maxActions) break;
            if (action instanceof vscode.CodeAction) {
                if (action.disabled) {
                    skippedActions.push({ title: action.title, reason: action.disabled.reason });
                    continue;
                }
                if (params.onlyPreferred && !action.isPreferred) {
                    skippedActions.push({ title: action.title, reason: "not preferred" });
                    continue;
                }
                considered += 1;
                let changed = false;
                if (action.edit && action.edit.size > 0) {
                    const ok = await vscode.workspace.applyEdit(action.edit);
                    if (!ok) throw new Error(`Failed to apply code action edit: ${action.title}`);
                    appliedEdits += action.edit.size;
                    changed = true;
                }
                if (action.command) {
                    await vscode.commands.executeCommand(action.command.command, ...(action.command.arguments ?? []));
                    executedCommands += 1;
                    changed = true;
                }
                if (changed) {
                    appliedActions.push(action.title);
                } else {
                    skippedActions.push({ title: action.title, reason: "no edits or commands" });
                }
                continue;
            }

            if (!action.command) {
                skippedActions.push({ title: action.title, reason: "command action missing command id" });
                continue;
            }
            considered += 1;
            await vscode.commands.executeCommand(action.command, ...(action.arguments ?? []));
            executedCommands += 1;
            appliedActions.push(action.title);
        }

        const shouldSave = params.save !== false;
        const saved = shouldSave && document.isDirty ? await document.save() : false;
        const diff = await this.maybeShowDiff(document.uri.fsPath, beforeContent, document, true);
        return {
            path: document.uri.fsPath,
            kind: params.kind,
            actionCount: actions.length,
            considered,
            appliedEdits,
            executedCommands,
            appliedActions,
            skippedActions,
            saved,
            isDirty: document.isDirty,
            diff,
        };
    }

    private async executeCompletion(params: {
        path: string;
        line: number;
        character: number;
        triggerCharacter?: string;
        itemResolveCount?: number;
    }) {
        const { document, position } = await this.positionParamsToDocument(params);
        const result = await vscode.commands.executeCommand<vscode.CompletionList<vscode.CompletionItem>>(
            "vscode.executeCompletionItemProvider",
            document.uri,
            position,
            params.triggerCharacter,
            params.itemResolveCount,
        );
        return {
            isIncomplete: result?.isIncomplete ?? false,
            items: result?.items.map(serializeCompletionItem) ?? [],
        };
    }

    private async executePrepareRename(params: { path: string; line: number; character: number }) {
        const { document, position } = await this.positionParamsToDocument(params);
        const result = await vscode.commands.executeCommand<vscode.Range | { range: vscode.Range; placeholder: string }>(
            "vscode.prepareRename",
            document.uri,
            position,
        );
        if (!result) {
            return { available: false };
        }
        return {
            available: true,
            ...serializePrepareRenameResult(result),
        };
    }

    private async executeRename(params: { path: string; line: number; character: number; newName: string }) {
        const { document, position } = await this.positionParamsToDocument(params);
        const result = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
            "vscode.executeDocumentRenameProvider",
            document.uri,
            position,
            params.newName,
        );
        return {
            edit: serializeWorkspaceEdit(result),
        };
    }

    private async executeCodeLens(params: { path: string; itemResolveCount?: number }) {
        const document = await this.openExistingTextDocument(this.toFileUri(params.path));
        const result =
            (await vscode.commands.executeCommand<vscode.CodeLens[]>(
                "vscode.executeCodeLensProvider",
                document.uri,
                params.itemResolveCount,
            )) ?? [];
        return {
            lenses: result.map(serializeCodeLens),
        };
    }

    private async executeInlayHints(params: {
        path: string;
        startLine: number;
        startCharacter: number;
        endLine: number;
        endCharacter: number;
    }) {
        const document = await this.openExistingTextDocument(this.toFileUri(params.path));
        const range = this.rangeParamsToRange(params);
        const result =
            (await vscode.commands.executeCommand<vscode.InlayHint[]>("vscode.executeInlayHintProvider", document.uri, range)) ?? [];
        return {
            hints: result.map(serializeInlayHint),
        };
    }

    private async executeCallHierarchyPrepare(params: { path: string; line: number; character: number }) {
        const { document, position } = await this.positionParamsToDocument(params);
        const items =
            (await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>("vscode.prepareCallHierarchy", document.uri, position)) ?? [];
        return {
            items: items.map(serializeCallHierarchyItem),
        };
    }

    private async executeCallHierarchyIncoming(params: { item: unknown }) {
        const item = deserializeCallHierarchyItem(params.item);
        const calls =
            (await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>("vscode.provideIncomingCalls", item)) ?? [];
        return {
            calls: calls.map(serializeCallHierarchyIncomingCall),
        };
    }

    private async executeCallHierarchyOutgoing(params: { item: unknown }) {
        const item = deserializeCallHierarchyItem(params.item);
        const calls =
            (await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>("vscode.provideOutgoingCalls", item)) ?? [];
        return {
            calls: calls.map(serializeCallHierarchyOutgoingCall),
        };
    }

    private async executeTypeHierarchyPrepare(params: { path: string; line: number; character: number }) {
        const { document, position } = await this.positionParamsToDocument(params);
        const items =
            (await vscode.commands.executeCommand<vscode.TypeHierarchyItem[]>("vscode.prepareTypeHierarchy", document.uri, position)) ?? [];
        return {
            items: items.map(serializeTypeHierarchyItem),
        };
    }

    private async executeTypeHierarchySupertypes(params: { item: unknown }) {
        const item = deserializeTypeHierarchyItem(params.item);
        const items =
            (await vscode.commands.executeCommand<vscode.TypeHierarchyItem[]>("vscode.provideSupertypes", item)) ?? [];
        return {
            items: items.map(serializeTypeHierarchyItem),
        };
    }

    private async executeTypeHierarchySubtypes(params: { item: unknown }) {
        const item = deserializeTypeHierarchyItem(params.item);
        const items =
            (await vscode.commands.executeCommand<vscode.TypeHierarchyItem[]>("vscode.provideSubtypes", item)) ?? [];
        return {
            items: items.map(serializeTypeHierarchyItem),
        };
    }

    private async executeSemanticTokens(params: {
        path: string;
        action?: "document" | "range";
        startLine?: number;
        startCharacter?: number;
        endLine?: number;
        endCharacter?: number;
    }) {
        const document = await this.openExistingTextDocument(this.toFileUri(params.path));
        if (params.action === "range") {
            if (
                typeof params.startLine !== "number" ||
                typeof params.startCharacter !== "number" ||
                typeof params.endLine !== "number" ||
                typeof params.endCharacter !== "number"
            ) {
                throw new Error("Range semantic tokens require startLine, startCharacter, endLine, and endCharacter");
            }
            const range = this.rangeParamsToRange(params as {
                startLine: number;
                startCharacter: number;
                endLine: number;
                endCharacter: number;
            });
            const [legend, tokens] = await Promise.all([
                vscode.commands.executeCommand<vscode.SemanticTokensLegend>(
                    "vscode.provideDocumentRangeSemanticTokensLegend",
                    document.uri,
                    range,
                ),
                vscode.commands.executeCommand<vscode.SemanticTokens>("vscode.provideDocumentRangeSemanticTokens", document.uri, range),
            ]);
            return {
                action: "range",
                legend: serializeSemanticTokensLegend(legend),
                tokens: serializeSemanticTokens(tokens),
            };
        }

        const [legend, tokens] = await Promise.all([
            vscode.commands.executeCommand<vscode.SemanticTokensLegend>("vscode.provideDocumentSemanticTokensLegend", document.uri),
            vscode.commands.executeCommand<vscode.SemanticTokens>("vscode.provideDocumentSemanticTokens", document.uri),
        ]);
        return {
            action: "document",
            legend: serializeSemanticTokensLegend(legend),
            tokens: serializeSemanticTokens(tokens),
        };
    }

    private async executeDocumentColors(params: { path: string }) {
        const document = await this.openExistingTextDocument(this.toFileUri(params.path));
        const colors =
            (await vscode.commands.executeCommand<vscode.ColorInformation[]>("vscode.executeDocumentColorProvider", document.uri)) ?? [];
        return {
            colors: colors.map(serializeColorInformation),
        };
    }

    private async executeColorPresentations(params: { path: string; color: unknown; range: unknown }) {
        const document = await this.openExistingTextDocument(this.toFileUri(params.path));
        const color = deserializeColor(params.color);
        const range = deserializeRange(params.range);
        const presentations =
            (await vscode.commands.executeCommand<vscode.ColorPresentation[]>("vscode.executeColorPresentationProvider", color, {
                uri: document.uri,
                range,
            })) ?? [];
        return {
            presentations: presentations.map(serializeColorPresentation),
        };
    }

    private async executeInlineValues(params: {
        path: string;
        startLine: number;
        startCharacter: number;
        endLine: number;
        endCharacter: number;
        frameId: number;
        stoppedLocation: unknown;
    }) {
        const document = await this.openExistingTextDocument(this.toFileUri(params.path));
        const viewPort = this.rangeParamsToRange(params);
        const inlineValues =
            (await vscode.commands.executeCommand<vscode.InlineValue[]>("vscode.executeInlineValueProvider", document.uri, viewPort, {
                frameId: params.frameId,
                stoppedLocation: deserializeRange(params.stoppedLocation),
            })) ?? [];
        return {
            inlineValues: inlineValues.map(serializeInlineValue),
        };
    }

    private async executeTesting(params: TestingExecuteParams) {
        if (!params?.action) {
            throw new Error("testing.execute requires an action");
        }

        if (params.action === "structuredState") {
            if (!this.structuredTesting) throw new Error("Structured testing service is not available");
            return this.structuredTesting.getState();
        }
        if (params.action === "structuredList") {
            if (!this.structuredTesting) throw new Error("Structured testing service is not available");
            return this.structuredTesting.listItems();
        }
        if (params.action === "structuredRefresh") {
            if (!this.structuredTesting) throw new Error("Structured testing service is not available");
            return await this.structuredTesting.refresh();
        }
        if (params.action === "structuredRun") {
            if (!this.structuredTesting) throw new Error("Structured testing service is not available");
            return this.structuredTesting.run(params.itemIds);
        }
        if (params.action === "structuredDetect") {
            if (!this.structuredTesting) throw new Error("Structured testing service is not available");
            return await this.structuredTesting.detect();
        }
        if (params.action === "structuredSetFamily") {
            if (!this.structuredTesting) throw new Error("Structured testing service is not available");
            if (!params.family) throw new Error("structuredSetFamily requires a family");
            return await this.structuredTesting.setFamily(params.family);
        }
        if (params.action === "structuredInstallRecommendedExtensions") {
            if (!this.structuredTesting) throw new Error("Structured testing service is not available");
            const recommendations = this.structuredTesting.getRecommendedExtensions(params.family);
            const installed: string[] = [];
            const alreadyInstalled: string[] = [];
            for (const recommendation of recommendations) {
                if (recommendation.installed) {
                    alreadyInstalled.push(recommendation.id);
                    continue;
                }
                await this.installExtension({ identifier: recommendation.id });
                installed.push(recommendation.id);
            }
            return {
                family: params.family ?? null,
                recommendations,
                installed,
                alreadyInstalled,
            };
        }

        const availableCommands = new Set(await vscode.commands.getCommands(true));
        const actions = (Object.entries(TESTING_COMMAND_BY_ACTION) as Array<[TestingCommandAction, string]>).map(([action, command]) => ({
            action,
            command,
            available: availableCommands.has(command),
            requiresActiveEditor: TESTING_ACTIONS_REQUIRING_ACTIVE_EDITOR.has(action),
        }));

        if (params.action === "support") {
            return {
                actions,
                availableActions: actions.filter((action) => action.available).map((action) => action.action),
                activeEditor: this.serializeEditorState(vscode.window.activeTextEditor),
                structured: this.structuredTesting?.getState() ?? null,
            };
        }

        const command = TESTING_COMMAND_BY_ACTION[params.action as TestingCommandAction];
        if (!command) {
            throw new Error(`Unknown testing action: ${params.action}`);
        }
        if (!availableCommands.has(command)) {
            throw new Error(`Testing action ${params.action} is not available in this VS Code window (missing command ${command})`);
        }
        if (TESTING_ACTIONS_REQUIRING_ACTIVE_EDITOR.has(params.action as TestingCommandAction)) {
            const activeEditor = vscode.window.activeTextEditor;
            if (!activeEditor || activeEditor.document.uri.scheme !== "file") {
                throw new Error(`Testing action ${params.action} requires an active file editor`);
            }
        }

        await vscode.commands.executeCommand(command);
        return {
            action: params.action,
            command,
            executed: true,
            activeEditor: this.serializeEditorState(vscode.window.activeTextEditor),
        };
    }

    private getDebugState() {
        const active = vscode.debug.activeDebugSession;
        const activeStackItem = vscode.debug.activeStackItem;
        return {
            activeSession: active
                ? {
                    id: active.id,
                    name: active.name,
                    type: active.type,
                    workspaceFolder: active.workspaceFolder?.uri.fsPath,
                    configuration: active.configuration,
                }
                : null,
            activeStackItem: activeStackItem
                ? activeStackItem instanceof vscode.DebugStackFrame
                    ? {
                        kind: "stackFrame",
                        sessionId: activeStackItem.session.id,
                        threadId: activeStackItem.threadId,
                        frameId: activeStackItem.frameId,
                    }
                    : {
                        kind: "thread",
                        sessionId: activeStackItem.session.id,
                        threadId: activeStackItem.threadId,
                    }
                : null,
            breakpoints: vscode.debug.breakpoints.map((breakpoint) => ({
                enabled: breakpoint.enabled,
                id: breakpoint.id,
            })),
        };
    }

    private async debugCustomRequest(params: { command: string; args?: unknown; sessionId?: string }) {
        const session = params.sessionId ? this.debugSessions.get(params.sessionId) : vscode.debug.activeDebugSession;
        if (!session) throw new Error("No active or tracked debug session available");
        return await session.customRequest(params.command, params.args);
    }

    private async listTasks() {
        const tasks = await vscode.tasks.fetchTasks();
        return {
            tasks: tasks.map((task) => ({
                name: task.name,
                source: task.source,
                definition: task.definition,
                detail: task.detail,
            })),
        };
    }

    private async runTask(params: { taskName: string; source?: string }) {
        const tasks = await vscode.tasks.fetchTasks();
        const match = tasks.find((task) => task.name === params.taskName && (!params.source || task.source === params.source));
        if (!match) throw new Error(`Task not found: ${params.taskName}`);
        const execution = await vscode.tasks.executeTask(match);
        return {
            started: true,
            taskName: match.name,
            source: match.source,
            execution: {
                taskName: execution.task.name,
                source: execution.task.source,
            },
        };
    }

    private async runTaskAndWait(params: TaskRunAndWaitParams) {
        const tasks = await vscode.tasks.fetchTasks();
        const match = tasks.find((task) => task.name === params.taskName && (!params.source || task.source === params.source));
        if (!match) throw new Error(`Task not found: ${params.taskName}`);

        const execution = await vscode.tasks.executeTask(match);
        const startedAt = Date.now();
        const timeoutMs = Math.max(0, params.timeoutMs ?? 300_000);

        return await new Promise((resolvePromise, rejectPromise) => {
            let settled = false;
            let timeoutHandle: NodeJS.Timeout | undefined;
            const disposables: vscode.Disposable[] = [];

            const cleanup = () => {
                if (timeoutHandle) clearTimeout(timeoutHandle);
                for (const disposable of disposables.splice(0)) disposable.dispose();
            };

            const finish = (fn: () => void) => {
                if (settled) return;
                settled = true;
                cleanup();
                fn();
            };

            disposables.push(
                vscode.tasks.onDidEndTaskProcess((event) => {
                    if (event.execution !== execution) return;
                    finish(() =>
                        resolvePromise({
                            started: true,
                            finished: true,
                            taskName: match.name,
                            source: match.source,
                            exitCode: event.exitCode ?? null,
                            durationMs: Date.now() - startedAt,
                        }),
                    );
                }),
                vscode.tasks.onDidEndTask((event) => {
                    if (event.execution !== execution) return;
                    finish(() =>
                        resolvePromise({
                            started: true,
                            finished: true,
                            taskName: match.name,
                            source: match.source,
                            exitCode: null,
                            durationMs: Date.now() - startedAt,
                            processExitCodeUnavailable: true,
                        }),
                    );
                }),
            );

            if (timeoutMs > 0) {
                timeoutHandle = setTimeout(() => {
                    execution.terminate();
                    finish(() => rejectPromise(new Error(`Task timed out after ${timeoutMs}ms: ${match.name}`)));
                }, timeoutMs);
            }
        });
    }
}
