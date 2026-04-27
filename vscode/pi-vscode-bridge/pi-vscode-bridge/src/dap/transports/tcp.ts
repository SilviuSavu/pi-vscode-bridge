import net from "node:net";
import { DapMessageReader, encodeDapMessage } from "../framing";
import { BaseUpstreamTransport } from "../transport-base";
import type { AnyDapProtocolMessage, ProxySessionTransportState, TcpTransportConfig } from "../types";

export class TcpUpstreamTransport extends BaseUpstreamTransport {
    private readonly socket: net.Socket;
    private readonly reader = new DapMessageReader();
    readonly runtimeInfo: ProxySessionTransportState;

    constructor(private readonly config: TcpTransportConfig) {
        super();
        this.runtimeInfo = {
            kind: "tcp",
            host: config.host,
            port: config.port,
        };
        this.socket = net.createConnection({ host: config.host, port: config.port });
        this.socket.on("data", (chunk: Buffer | string) => {
            try {
                for (const message of this.reader.append(chunk)) {
                    this.onMessageEmitter.fire(message);
                }
            } catch (error) {
                this.onErrorEmitter.fire(error instanceof Error ? error : new Error(String(error)));
            }
        });
        this.socket.on("error", (error) => {
            this.onErrorEmitter.fire(error);
        });
        this.socket.on("close", (hadError) => {
            this.onExitEmitter.fire({ code: hadError ? 1 : 0 });
        });
    }

    send(message: AnyDapProtocolMessage): void {
        this.socket.write(encodeDapMessage(message));
    }

    override dispose(): void {
        this.socket.end();
        this.socket.destroy();
        super.dispose();
    }
}
