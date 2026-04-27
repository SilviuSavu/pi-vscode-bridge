import type { UpstreamDebugAdapterTransport } from "./transport-base";
import { PipeUpstreamTransport } from "./transports/pipe";
import { StdioUpstreamTransport } from "./transports/stdio";
import { TcpUpstreamTransport } from "./transports/tcp";
import type { UpstreamTransportConfig } from "./types";

export type { UpstreamDebugAdapterTransport } from "./transport-base";

export function createUpstreamTransport(config: UpstreamTransportConfig): UpstreamDebugAdapterTransport {
    switch (config.kind) {
        case "executable":
            return new StdioUpstreamTransport(config);
        case "tcp":
            return new TcpUpstreamTransport(config);
        case "pipe":
            return new PipeUpstreamTransport(config);
    }
}
