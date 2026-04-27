import * as vscode from "vscode";
import { createMirrorEvent } from "./mirror";
import { SessionLogWriter } from "./session-log";
import { DapSessionRegistry } from "./session-registry";
import type {
    AnyDapProtocolMessage,
    DapEventMessage,
    DapRequestMessage,
    DapResponseMessage,
    NormalizedPiProxyConfig,
    PendingPiRequest,
    ProxySessionState,
    TransportExitInfo,
} from "./types";
import { createUpstreamTransport, type UpstreamDebugAdapterTransport } from "./upstream-transport";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

function asDapProtocolMessage(message: vscode.DebugProtocolMessage): AnyDapProtocolMessage {
    const value = message as unknown;
    if (!isRecord(value) || typeof value.type !== "string" || typeof value.seq !== "number") {
        throw new Error("Received malformed DAP message");
    }
    return value as unknown as AnyDapProtocolMessage;
}

function isDapRequestMessage(message: AnyDapProtocolMessage): message is DapRequestMessage {
    return message.type === "request";
}

function isDapResponseMessage(message: AnyDapProtocolMessage): message is DapResponseMessage {
    return message.type === "response";
}

function isDapEventMessage(message: AnyDapProtocolMessage): message is DapEventMessage {
    return message.type === "event";
}

export class PiDapProxyAdapter implements vscode.DebugAdapter {
    private readonly onDidSendMessageEmitter = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
    readonly onDidSendMessage = this.onDidSendMessageEmitter.event;

    private readonly state: ProxySessionState;
    private readonly sessionLog: SessionLogWriter;
    private readonly transportDisposables: vscode.Disposable[] = [];
    private transport?: UpstreamDebugAdapterTransport;
    private transportReady?: Promise<void>;
    private writeChain = Promise.resolve();
    private disposed = false;
    private terminatedEventForwarded = false;

    constructor(
        private readonly session: vscode.DebugSession,
        private readonly normalizedConfig: NormalizedPiProxyConfig,
        private readonly registry: DapSessionRegistry,
    ) {
        const record = this.registry.getRecord(session.id) ?? this.registry.registerSession(session, normalizedConfig);
        this.state = record.state;
        this.registry.attachController(session.id, this);
        this.sessionLog = new SessionLogWriter(normalizedConfig.logFile);
    }

    handleMessage(message: vscode.DebugProtocolMessage): void {
        let dapMessage: AnyDapProtocolMessage;
        try {
            dapMessage = asDapProtocolMessage(message);
        } catch (error) {
            this.reportError(`Ignoring malformed editor DAP message: ${toError(error).message}`);
            return;
        }

        this.recordMirror("editor->proxy", dapMessage);
        void this.enqueue(async () => {
            await this.processEditorMessage(dapMessage);
        }).catch((error) => {
            this.reportError(`Failed to process editor DAP message: ${toError(error).message}`);
        });
    }

    requestFromPi(command: string, args?: unknown, timeoutMs = 10000): Promise<DapResponseMessage> {
        if (this.disposed) {
            return Promise.reject(new Error(`DAP session ${this.state.sessionId} is disposed`));
        }

        return awaitablePiRequest(this.enqueue.bind(this), async (resolve, reject) => {
            await this.ensureTransport();
            const adapterSeq = this.nextAdapterSeq();
            const request: DapRequestMessage = {
                seq: adapterSeq,
                type: "request",
                command,
                arguments: args,
            };

            const timeoutHandle = setTimeout(() => {
                this.state.pendingPiRequests.delete(adapterSeq);
                reject(new Error(`Timed out waiting for DAP response to '${command}' after ${timeoutMs}ms`));
            }, timeoutMs);

            const pendingRequest: PendingPiRequest = {
                origin: "pi",
                adapterSeq,
                command,
                issuedAt: Date.now(),
                resolve: (response) => {
                    clearTimeout(timeoutHandle);
                    resolve(response);
                },
                reject: (error) => {
                    clearTimeout(timeoutHandle);
                    reject(error);
                },
                timeoutHandle,
            };

            this.state.pendingPiRequests.set(adapterSeq, pendingRequest);
            this.recordMirror("pi->proxy", request);
            try {
                this.sendToAdapter(request);
            } catch (error) {
                this.state.pendingPiRequests.delete(adapterSeq);
                clearTimeout(timeoutHandle);
                throw error;
            }
        });
    }

    private async processEditorMessage(message: AnyDapProtocolMessage): Promise<void> {
        try {
            await this.ensureTransport();

            if (isDapRequestMessage(message)) {
                this.forwardEditorRequest(message);
                return;
            }
            if (isDapResponseMessage(message)) {
                this.forwardEditorResponse(message);
                return;
            }
            if (isDapEventMessage(message)) {
                this.forwardEditorEvent(message);
            }
        } catch (error) {
            if (isDapRequestMessage(message)) {
                this.sendErrorResponseToEditor(message, toError(error));
                return;
            }
            throw error;
        }
    }

    private forwardEditorRequest(message: DapRequestMessage): void {
        if (message.command === "initialize") {
            this.state.lifecycle = "initializing";
            this.registry.updateSession(this.state.sessionId);
        }

        const adapterSeq = this.nextAdapterSeq();
        const outgoing: DapRequestMessage = {
            seq: adapterSeq,
            type: "request",
            command: message.command,
            arguments: this.rewriteRequestArguments(message),
        };
        this.state.pendingEditorRequests.set(adapterSeq, {
            origin: "editor",
            adapterSeq,
            command: message.command,
            editorSeq: message.seq,
            issuedAt: Date.now(),
        });

        try {
            this.sendToAdapter(outgoing);
        } catch (error) {
            this.state.pendingEditorRequests.delete(adapterSeq);
            throw error;
        }
    }

    private forwardEditorResponse(message: DapResponseMessage): void {
        const pending = this.state.pendingAdapterRequests.get(message.request_seq);
        if (!pending) {
            throw new Error(`No pending adapter reverse request found for editor request_seq=${message.request_seq}`);
        }
        this.state.pendingAdapterRequests.delete(message.request_seq);
        const outgoing: DapResponseMessage = {
            seq: this.nextAdapterSeq(),
            type: "response",
            request_seq: pending.adapterSeq,
            success: message.success,
            command: message.command,
            message: message.message,
            body: message.body,
        };
        this.sendToAdapter(outgoing);
    }

    private forwardEditorEvent(message: DapEventMessage): void {
        const outgoing: DapEventMessage = {
            seq: this.nextAdapterSeq(),
            type: "event",
            event: message.event,
            body: message.body,
        };
        this.sendToAdapter(outgoing);
    }

    private rewriteRequestArguments(message: DapRequestMessage): unknown {
        if (message.command === "launch" || message.command === "attach") {
            return this.normalizedConfig.dapArguments;
        }
        return message.arguments;
    }

    private async ensureTransport(): Promise<void> {
        if (this.transport) return;
        if (this.disposed) throw new Error(`DAP session ${this.state.sessionId} is disposed`);
        if (!this.transportReady) {
            this.transportReady = (async () => {
                const transport = createUpstreamTransport(this.normalizedConfig.upstreamTransport);
                this.transport = transport;
                this.state.transport = transport.runtimeInfo;
                this.registry.updateSession(this.state.sessionId);
                this.transportDisposables.push(
                    transport.onMessage((message) => {
                        this.handleAdapterMessage(message);
                    }),
                    transport.onError((error) => {
                        this.handleTransportError(error);
                    }),
                    transport.onExit((info) => {
                        this.handleTransportExit(info);
                    }),
                );
            })();
        }
        await this.transportReady;
    }

    private handleAdapterMessage(message: AnyDapProtocolMessage): void {
        this.recordMirror("adapter->proxy", message);

        if (isDapResponseMessage(message)) {
            this.handleAdapterResponse(message);
            return;
        }
        if (isDapRequestMessage(message)) {
            this.handleAdapterReverseRequest(message);
            return;
        }
        if (isDapEventMessage(message)) {
            this.handleAdapterEvent(message);
        }
    }

    private handleAdapterResponse(message: DapResponseMessage): void {
        const editorRequest = this.state.pendingEditorRequests.get(message.request_seq);
        if (editorRequest) {
            this.state.pendingEditorRequests.delete(message.request_seq);
            this.captureInitializeCapabilities(message);
            if (message.success && (message.command === "launch" || message.command === "attach")) {
                this.state.lifecycle = "running";
                this.registry.updateSession(this.state.sessionId);
            }
            const outgoing: DapResponseMessage = {
                seq: this.nextEditorSeq(),
                type: "response",
                request_seq: editorRequest.editorSeq,
                success: message.success,
                command: message.command,
                message: message.message,
                body: message.body,
            };
            this.sendToEditor(outgoing);
            return;
        }

        const piRequest = this.state.pendingPiRequests.get(message.request_seq);
        if (piRequest) {
            this.state.pendingPiRequests.delete(message.request_seq);
            this.recordMirror("proxy->pi", message);
            piRequest.resolve(message);
            return;
        }

        this.reportError(
            `Received adapter response for unknown request_seq=${message.request_seq} (${message.command}) in session ${this.state.sessionId}`,
        );
    }

    private handleAdapterReverseRequest(message: DapRequestMessage): void {
        const editorSeq = this.nextEditorSeq();
        this.state.pendingAdapterRequests.set(editorSeq, {
            origin: "adapter",
            adapterSeq: message.seq,
            command: message.command,
            editorSeq,
            issuedAt: Date.now(),
        });
        const outgoing: DapRequestMessage = {
            seq: editorSeq,
            type: "request",
            command: message.command,
            arguments: message.arguments,
        };
        this.sendToEditor(outgoing);
    }

    private handleAdapterEvent(message: DapEventMessage): void {
        if (message.event === "terminated") {
            this.terminatedEventForwarded = true;
            this.state.lifecycle = "terminated";
            this.state.terminatedAt = this.state.terminatedAt ?? new Date().toISOString();
            this.registry.updateSession(this.state.sessionId);
        }
        const outgoing: DapEventMessage = {
            seq: this.nextEditorSeq(),
            type: "event",
            event: message.event,
            body: message.body,
        };
        this.sendToEditor(outgoing);
    }

    private captureInitializeCapabilities(message: DapResponseMessage): void {
        if (message.command !== "initialize" || !message.success || !isRecord(message.body)) return;
        this.state.adapterCapabilities = { ...message.body };
        this.registry.updateSession(this.state.sessionId);
    }

    private sendToAdapter(message: AnyDapProtocolMessage): void {
        if (!this.transport) throw new Error(`No upstream adapter transport is available for session ${this.state.sessionId}`);
        this.transport.send(message);
        this.recordMirror("proxy->adapter", message);
    }

    private sendToEditor(message: AnyDapProtocolMessage): void {
        this.onDidSendMessageEmitter.fire(message as unknown as vscode.DebugProtocolMessage);
        this.recordMirror("proxy->editor", message);
    }

    private sendErrorResponseToEditor(request: DapRequestMessage, error: Error): void {
        this.reportError(`Failed to forward '${request.command}' to adapter: ${error.message}`);
        const response: DapResponseMessage = {
            seq: this.nextEditorSeq(),
            type: "response",
            request_seq: request.seq,
            success: false,
            command: request.command,
            message: error.message,
        };
        this.sendToEditor(response);
    }

    private handleTransportError(error: Error): void {
        this.state.lastError = error.message;
        this.registry.updateSession(this.state.sessionId);
        this.reportError(error.message);
    }

    private handleTransportExit(info: TransportExitInfo): void {
        if (this.disposed) return;
        const reason = info.signal
            ? `Upstream debug adapter exited with signal ${info.signal}`
            : `Upstream debug adapter exited with code ${info.code ?? 0}`;
        this.state.lastError = reason;
        this.state.lifecycle = "terminated";
        this.state.terminatedAt = this.state.terminatedAt ?? new Date().toISOString();
        this.registry.updateSession(this.state.sessionId);

        for (const pending of this.state.pendingEditorRequests.values()) {
            const response: DapResponseMessage = {
                seq: this.nextEditorSeq(),
                type: "response",
                request_seq: pending.editorSeq,
                success: false,
                command: pending.command,
                message: reason,
            };
            this.sendToEditor(response);
        }
        this.state.pendingEditorRequests.clear();

        for (const pending of this.state.pendingPiRequests.values()) {
            if (pending.timeoutHandle) clearTimeout(pending.timeoutHandle);
            pending.reject(new Error(reason));
        }
        this.state.pendingPiRequests.clear();
        this.state.pendingAdapterRequests.clear();

        if (!this.terminatedEventForwarded) {
            this.terminatedEventForwarded = true;
            this.sendToEditor({
                seq: this.nextEditorSeq(),
                type: "event",
                event: "terminated",
                body: {
                    restart: false,
                },
            });
        }
    }

    private recordMirror(leg: "editor->proxy" | "proxy->adapter" | "adapter->proxy" | "proxy->editor" | "pi->proxy" | "proxy->pi", message: AnyDapProtocolMessage): void {
        const event = createMirrorEvent(this.state.sessionId, leg, message);
        this.sessionLog.append(event);
        this.registry.recordProtocolMessage(event);
    }

    private nextAdapterSeq(): number {
        const next = this.state.nextProxyToAdapterSeq;
        this.state.nextProxyToAdapterSeq += 1;
        return next;
    }

    private nextEditorSeq(): number {
        const next = this.state.nextProxyToEditorSeq;
        this.state.nextProxyToEditorSeq += 1;
        return next;
    }

    private enqueue<T>(work: () => Promise<T>): Promise<T> {
        const next = this.writeChain.then(work, work);
        this.writeChain = next.then(
            () => undefined,
            () => undefined,
        );
        return next;
    }

    private reportError(message: string): void {
        vscode.debug.activeDebugConsole.appendLine(`[Pi DAP Proxy] ${message}`);
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (const disposable of this.transportDisposables.splice(0)) disposable.dispose();
        for (const pending of this.state.pendingPiRequests.values()) {
            if (pending.timeoutHandle) clearTimeout(pending.timeoutHandle);
            pending.reject(new Error(`DAP session ${this.state.sessionId} was disposed`));
        }
        this.state.pendingPiRequests.clear();
        this.state.pendingEditorRequests.clear();
        this.state.pendingAdapterRequests.clear();
        this.transport?.dispose();
        this.transport = undefined;
        this.sessionLog.dispose();
        this.onDidSendMessageEmitter.dispose();
    }
}

function awaitablePiRequest(
    enqueue: (work: () => Promise<void>) => Promise<void>,
    work: (resolve: (response: DapResponseMessage) => void, reject: (error: Error) => void) => Promise<void>,
): Promise<DapResponseMessage> {
    return new Promise<DapResponseMessage>((resolve, reject) => {
        void enqueue(async () => {
            try {
                await work(resolve, reject);
            } catch (error) {
                reject(toError(error));
            }
        }).catch((error) => {
            reject(toError(error));
        });
    });
}
