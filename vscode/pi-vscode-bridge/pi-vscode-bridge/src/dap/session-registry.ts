import * as vscode from "vscode";
import { createProxySessionState, toDapSessionDetails, toDapSessionSummary } from "./session-state";
import type {
    DapProtocolMirrorEvent,
    DapSessionController,
    DapSessionDetails,
    DapSessionRecord,
    DapSessionSummary,
    NormalizedPiProxyConfig,
} from "./types";

export type DapRegistryEvent =
    | { type: "sessionStarted"; session: DapSessionSummary }
    | { type: "sessionUpdated"; session: DapSessionSummary }
    | { type: "sessionTerminated"; session: DapSessionSummary }
    | { type: "protocolMessage"; event: DapProtocolMirrorEvent };

export class DapSessionRegistry implements vscode.Disposable {
    private readonly sessions = new Map<string, DapSessionRecord>();
    private readonly onDidEmitEventEmitter = new vscode.EventEmitter<DapRegistryEvent>();
    readonly onDidEmitEvent = this.onDidEmitEventEmitter.event;
    private readonly disposables: vscode.Disposable[] = [];

    constructor() {
        this.disposables.push(
            vscode.debug.onDidTerminateDebugSession((session) => {
                this.disposeSession(session.id, "VS Code terminated the debug session");
            }),
        );
    }

    registerSession(
        session: vscode.DebugSession,
        normalizedConfig: NormalizedPiProxyConfig,
        controller?: DapSessionController,
    ): DapSessionRecord {
        const existing = this.sessions.get(session.id);
        if (existing) {
            existing.controller = controller ?? existing.controller;
            return existing;
        }

        const record: DapSessionRecord = {
            session,
            state: createProxySessionState(session, normalizedConfig),
            controller,
            subscribers: new Set(),
        };
        this.sessions.set(session.id, record);
        this.onDidEmitEventEmitter.fire({
            type: "sessionStarted",
            session: toDapSessionSummary(record.state),
        });
        return record;
    }

    attachController(sessionId: string, controller: DapSessionController): void {
        const record = this.getRecordOrThrow(sessionId);
        record.controller = controller;
    }

    getRecord(sessionId: string): DapSessionRecord | undefined {
        return this.sessions.get(sessionId);
    }

    getRecordOrThrow(sessionId: string): DapSessionRecord {
        const record = this.sessions.get(sessionId);
        if (!record) throw new Error(`Unknown proxied DAP session: ${sessionId}`);
        return record;
    }

    getSessionSummary(sessionId: string): DapSessionSummary | undefined {
        const record = this.sessions.get(sessionId);
        return record ? toDapSessionSummary(record.state) : undefined;
    }

    getSessionDetails(sessionId: string): DapSessionDetails | undefined {
        const record = this.sessions.get(sessionId);
        return record ? toDapSessionDetails(record.state) : undefined;
    }

    listSessionSummaries(): DapSessionSummary[] {
        return Array.from(this.sessions.values(), (record) => toDapSessionSummary(record.state));
    }

    updateSession(sessionId: string): void {
        const record = this.getRecordOrThrow(sessionId);
        this.onDidEmitEventEmitter.fire({
            type: "sessionUpdated",
            session: toDapSessionSummary(record.state),
        });
    }

    recordProtocolMessage(event: DapProtocolMirrorEvent): void {
        this.onDidEmitEventEmitter.fire({
            type: "protocolMessage",
            event,
        });
    }

    subscribe(clientId: string, sessionId: string): DapSessionSummary {
        const record = this.getRecordOrThrow(sessionId);
        record.subscribers.add(clientId);
        return toDapSessionSummary(record.state);
    }

    unsubscribe(clientId: string, sessionId: string): boolean {
        const record = this.sessions.get(sessionId);
        if (!record) return false;
        return record.subscribers.delete(clientId);
    }

    removeClient(clientId: string): void {
        for (const record of this.sessions.values()) {
            record.subscribers.delete(clientId);
        }
    }

    getSubscribers(sessionId: string): string[] {
        const record = this.sessions.get(sessionId);
        return record ? Array.from(record.subscribers) : [];
    }

    disposeSession(sessionId: string, reason?: string): void {
        const record = this.sessions.get(sessionId);
        if (!record) return;

        record.state.lifecycle = "terminated";
        record.state.terminatedAt = record.state.terminatedAt ?? new Date().toISOString();
        record.state.lastError = reason ?? record.state.lastError;
        this.sessions.delete(sessionId);
        try {
            record.controller?.dispose();
        } catch {
            // ignore teardown errors
        }

        this.onDidEmitEventEmitter.fire({
            type: "sessionTerminated",
            session: toDapSessionSummary(record.state),
        });
    }

    async waitForSession(predicate: (session: DapSessionSummary) => boolean, timeoutMs = 4000): Promise<DapSessionSummary> {
        for (const session of this.listSessionSummaries()) {
            if (predicate(session)) return session;
        }

        return await new Promise<DapSessionSummary>((resolve, reject) => {
            const timer = setTimeout(() => {
                disposable.dispose();
                reject(new Error(`Timed out waiting for proxied DAP session after ${timeoutMs}ms`));
            }, timeoutMs);

            const disposable = this.onDidEmitEvent((event) => {
                if (event.type !== "sessionStarted") return;
                if (!predicate(event.session)) return;
                clearTimeout(timer);
                disposable.dispose();
                resolve(event.session);
            });
        });
    }

    dispose(): void {
        for (const disposable of this.disposables.splice(0)) disposable.dispose();
        for (const sessionId of Array.from(this.sessions.keys())) {
            this.disposeSession(sessionId, "DAP session registry disposed");
        }
        this.onDidEmitEventEmitter.dispose();
    }
}
