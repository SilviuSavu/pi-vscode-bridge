import * as vscode from "vscode";
import { PiDapProxyAdapter } from "./adapter";
import { PI_DAP_PROXY_NORMALIZED_CONFIG_KEY } from "./debug-types";
import { normalizePiProxyConfig } from "./normalize-config";
import { DapSessionRegistry } from "./session-registry";
import type { NormalizedPiProxyConfig } from "./types";

function getNormalizedConfig(session: vscode.DebugSession): NormalizedPiProxyConfig {
    const embedded = session.configuration?.[PI_DAP_PROXY_NORMALIZED_CONFIG_KEY];
    if (embedded && typeof embedded === "object") {
        return embedded as NormalizedPiProxyConfig;
    }
    return normalizePiProxyConfig(session.configuration, session.workspaceFolder);
}

export class PiDapDescriptorFactory implements vscode.DebugAdapterDescriptorFactory {
    constructor(private readonly registry: DapSessionRegistry) { }

    createDebugAdapterDescriptor(
        session: vscode.DebugSession,
    ): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
        const normalizedConfig = getNormalizedConfig(session);
        const adapter = new PiDapProxyAdapter(session, normalizedConfig, this.registry);
        this.registry.registerSession(session, normalizedConfig, adapter);
        return new vscode.DebugAdapterInlineImplementation(adapter);
    }
}
