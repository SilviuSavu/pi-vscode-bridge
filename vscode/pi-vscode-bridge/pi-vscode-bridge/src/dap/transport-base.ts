import * as vscode from "vscode";
import type { AnyDapProtocolMessage, ProxySessionTransportState, TransportExitInfo } from "./types";

export interface UpstreamDebugAdapterTransport extends vscode.Disposable {
    readonly onMessage: vscode.Event<AnyDapProtocolMessage>;
    readonly onError: vscode.Event<Error>;
    readonly onExit: vscode.Event<TransportExitInfo>;
    readonly runtimeInfo: ProxySessionTransportState;
    send(message: AnyDapProtocolMessage): void;
}

export abstract class BaseUpstreamTransport implements UpstreamDebugAdapterTransport {
    protected readonly onMessageEmitter = new vscode.EventEmitter<AnyDapProtocolMessage>();
    protected readonly onErrorEmitter = new vscode.EventEmitter<Error>();
    protected readonly onExitEmitter = new vscode.EventEmitter<TransportExitInfo>();

    readonly onMessage = this.onMessageEmitter.event;
    readonly onError = this.onErrorEmitter.event;
    readonly onExit = this.onExitEmitter.event;

    abstract readonly runtimeInfo: ProxySessionTransportState;
    abstract send(message: AnyDapProtocolMessage): void;

    dispose(): void {
        this.onMessageEmitter.dispose();
        this.onErrorEmitter.dispose();
        this.onExitEmitter.dispose();
    }
}
