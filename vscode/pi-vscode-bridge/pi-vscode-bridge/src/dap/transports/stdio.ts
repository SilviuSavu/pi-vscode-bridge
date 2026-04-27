import { spawn } from "node:child_process";
import { DapMessageReader, encodeDapMessage } from "../framing";
import { BaseUpstreamTransport } from "../transport-base";
import type { AnyDapProtocolMessage, ExecutableTransportConfig, ProxySessionTransportState } from "../types";

export class StdioUpstreamTransport extends BaseUpstreamTransport {
    private readonly child;
    private readonly reader = new DapMessageReader();
    readonly runtimeInfo: ProxySessionTransportState;

    constructor(private readonly config: ExecutableTransportConfig) {
        super();
        this.child = spawn(config.command, config.args, {
            cwd: config.cwd,
            env: config.env ? { ...process.env, ...config.env } : process.env,
            stdio: ["pipe", "pipe", "pipe"],
        });
        this.runtimeInfo = {
            kind: "executable",
            command: config.command,
            args: [...config.args],
            cwd: config.cwd,
            pid: this.child.pid ?? undefined,
        };

        this.child.stdout?.on("data", (chunk: Buffer | string) => {
            try {
                for (const message of this.reader.append(chunk)) {
                    this.onMessageEmitter.fire(message);
                }
            } catch (error) {
                this.onErrorEmitter.fire(error instanceof Error ? error : new Error(String(error)));
            }
        });
        this.child.on("error", (error) => {
            this.onErrorEmitter.fire(error);
        });
        this.child.on("exit", (code, signal) => {
            this.onExitEmitter.fire({
                code: code ?? undefined,
                signal: signal ?? undefined,
            });
        });
    }

    send(message: AnyDapProtocolMessage): void {
        if (!this.child.stdin || this.child.killed) {
            throw new Error(`Upstream debug adapter process is not writable: ${this.config.command}`);
        }
        this.child.stdin.write(encodeDapMessage(message));
    }

    override dispose(): void {
        this.child.stdin?.end();
        if (!this.child.killed) {
            this.child.kill();
        }
        super.dispose();
    }
}
