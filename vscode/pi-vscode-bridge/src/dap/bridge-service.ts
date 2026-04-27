import * as vscode from "vscode";
import type {
    DapGetSessionParams,
    DapRequestParams,
    DapStartDebuggingParams,
    DapStopDebuggingParams,
    DapSubscribeParams,
    DapUnsubscribeParams,
} from "../protocol";
import { PI_DAP_PROXY_TYPE } from "./debug-types";
import { DapSessionRegistry, type DapRegistryEvent } from "./session-registry";

type BridgePublisher = (event: string, params?: unknown, targetClientIds?: string[]) => void;

export class DapBridgeService implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];
    private publisher?: BridgePublisher;

    constructor(private readonly registry: DapSessionRegistry) {
        this.disposables.push(
            this.registry.onDidEmitEvent((event) => {
                this.handleRegistryEvent(event);
            }),
        );
    }

    setPublisher(publisher: BridgePublisher): void {
        this.publisher = publisher;
    }

    listSessions() {
        return {
            sessions: this.registry.listSessionSummaries(),
        };
    }

    getSession(params: DapGetSessionParams) {
        const session = this.registry.getSessionDetails(params.sessionId);
        if (!session) throw new Error(`Unknown proxied DAP session: ${params.sessionId}`);
        return { session };
    }

    async request(_clientId: string, params: DapRequestParams) {
        const record = this.registry.getRecordOrThrow(params.sessionId);
        if (!record.controller) {
            throw new Error(`Proxied DAP session ${params.sessionId} is not ready to accept Pi requests`);
        }
        const response = await record.controller.requestFromPi(params.command, params.arguments, params.timeoutMs);
        return { response };
    }

    subscribe(clientId: string, params: DapSubscribeParams) {
        const session = this.registry.subscribe(clientId, params.sessionId);
        return {
            subscribed: true,
            session,
        };
    }

    unsubscribe(clientId: string, params: DapUnsubscribeParams) {
        this.registry.unsubscribe(clientId, params.sessionId);
        return {
            unsubscribed: true,
            sessionId: params.sessionId,
        };
    }

    async startDebugging(params: DapStartDebuggingParams) {
        if (!params.name && !params.configuration) {
            throw new Error("dap.startDebugging requires either a configuration object or a launch name");
        }
        if (params.configuration && params.configuration.type !== PI_DAP_PROXY_TYPE) {
            throw new Error(`dap.startDebugging only supports ${PI_DAP_PROXY_TYPE} configurations`);
        }

        const beforeSessionIds = new Set(this.registry.listSessionSummaries().map((session) => session.sessionId));
        const folder = params.folderPath
            ? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(params.folderPath))
            : vscode.workspace.workspaceFolders?.[0];
        const parentSession = params.parentSessionId ? this.registry.getRecord(params.parentSessionId)?.session : undefined;
        const options: vscode.DebugSessionOptions = {
            parentSession,
            noDebug: params.noDebug,
            suppressSaveBeforeStart: params.suppressSaveBeforeStart,
            lifecycleManagedByParent: params.lifecycleManagedByParent,
            compact: params.compact,
        };

        const started = await vscode.debug.startDebugging(
            folder,
            (params.configuration as vscode.DebugConfiguration | undefined) ?? params.name!,
            options,
        );
        let session = null;
        if (started) {
            try {
                session = await this.registry.waitForSession((candidate) => !beforeSessionIds.has(candidate.sessionId), 3000);
            } catch {
                session = null;
            }
        }

        return {
            started,
            session,
        };
    }

    async stopDebugging(params: DapStopDebuggingParams = {}) {
        const session = params.sessionId ? this.registry.getRecord(params.sessionId)?.session : undefined;
        await vscode.debug.stopDebugging(session);
        return {
            stopped: true,
            sessionId: session?.id ?? params.sessionId ?? null,
        };
    }

    onClientDisconnected(clientId: string): void {
        this.registry.removeClient(clientId);
    }

    dispose(): void {
        for (const disposable of this.disposables.splice(0)) disposable.dispose();
    }

    private handleRegistryEvent(event: DapRegistryEvent): void {
        if (!this.publisher) return;

        switch (event.type) {
            case "sessionStarted":
                this.publisher("dap.sessionStarted", event.session);
                return;
            case "sessionTerminated":
                this.publisher("dap.sessionTerminated", event.session);
                return;
            case "protocolMessage": {
                const session = this.registry.getSessionSummary(event.event.sessionId);
                if (session && !session.mirrorToPi) return;
                const subscribers = this.registry.getSubscribers(event.event.sessionId);
                if (subscribers.length === 0) return;
                this.publisher("dap.protocolMessage", event.event, subscribers);
                return;
            }
            case "sessionUpdated":
                return;
        }
    }
}
