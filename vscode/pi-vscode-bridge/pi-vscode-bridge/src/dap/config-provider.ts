import * as vscode from "vscode";
import { PI_DAP_PROXY_NORMALIZED_CONFIG_KEY, PI_DAP_PROXY_TYPE } from "./debug-types";
import { normalizePiProxyConfig } from "./normalize-config";

function showConfigError(error: unknown): undefined {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`Pi DAP Proxy: ${message}`);
    return undefined;
}

export class PiDapConfigProvider implements vscode.DebugConfigurationProvider {
    provideDebugConfigurations(_folder: vscode.WorkspaceFolder | undefined): vscode.ProviderResult<vscode.DebugConfiguration[]> {
        return [
            {
                type: PI_DAP_PROXY_TYPE,
                request: "launch",
                name: "Pi DAP Proxy",
                upstream: {
                    kind: "executable",
                    command: "node",
                    args: ["/absolute/path/to/adapter.js"],
                    cwd: "${workspaceFolder}",
                },
                dap: {
                    program: "${file}",
                    cwd: "${workspaceFolder}",
                },
                mirrorToPi: true,
            },
        ];
    }

    resolveDebugConfiguration(
        folder: vscode.WorkspaceFolder | undefined,
        debugConfiguration: vscode.DebugConfiguration,
    ): vscode.ProviderResult<vscode.DebugConfiguration> {
        if (debugConfiguration.type !== PI_DAP_PROXY_TYPE) return debugConfiguration;
        if (!debugConfiguration.name) {
            debugConfiguration.name = "Pi DAP Proxy";
        }
        if (!debugConfiguration.request) {
            debugConfiguration.request = "launch";
        }
        return debugConfiguration;
    }

    resolveDebugConfigurationWithSubstitutedVariables(
        folder: vscode.WorkspaceFolder | undefined,
        debugConfiguration: vscode.DebugConfiguration,
    ): vscode.ProviderResult<vscode.DebugConfiguration> {
        if (debugConfiguration.type !== PI_DAP_PROXY_TYPE) return debugConfiguration;

        try {
            const normalizedConfig = normalizePiProxyConfig(debugConfiguration, folder);
            return {
                ...debugConfiguration,
                name: normalizedConfig.name,
                [PI_DAP_PROXY_NORMALIZED_CONFIG_KEY]: normalizedConfig,
            };
        } catch (error) {
            return showConfigError(error);
        }
    }
}
