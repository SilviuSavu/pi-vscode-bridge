import { isAbsolute, resolve } from "node:path";
import type * as vscode from "vscode";
import { PI_DAP_PROXY_TYPE } from "./debug-types";
import type { NormalizedPiProxyConfig, PipeTransportConfig, UpstreamTransportConfig } from "./types";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown, field: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw new Error(`${field} must be a string`);
    return value;
}

function asOptionalBoolean(value: unknown, field: string): boolean | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
    return value;
}

function resolveWorkspacePath(input: string, folder?: vscode.WorkspaceFolder): string {
    if (isAbsolute(input)) return input;
    if (!folder) return resolve(input);
    return resolve(folder.uri.fsPath, input);
}

function normalizeEnv(value: unknown): Record<string, string> | undefined {
    if (value === undefined) return undefined;
    if (!isRecord(value)) throw new Error("upstream.env must be an object of string values");
    const env: Record<string, string> = {};
    for (const [key, envValue] of Object.entries(value)) {
        if (typeof envValue !== "string") throw new Error(`upstream.env.${key} must be a string`);
        env[key] = envValue;
    }
    return env;
}

function normalizePipeTransport(value: Record<string, unknown>, folder?: vscode.WorkspaceFolder): PipeTransportConfig {
    if (typeof value.path !== "string" || value.path.trim().length === 0) {
        throw new Error("upstream.path is required when upstream.kind=pipe");
    }
    return {
        kind: "pipe",
        path: resolveWorkspacePath(value.path, folder),
    };
}

function normalizeUpstreamTransport(value: unknown, folder?: vscode.WorkspaceFolder): UpstreamTransportConfig {
    if (!isRecord(value)) throw new Error("pi-dap-proxy requires an upstream object");
    if (value.kind !== "executable" && value.kind !== "tcp" && value.kind !== "pipe") {
        throw new Error("upstream.kind must be one of: executable, tcp, pipe");
    }

    switch (value.kind) {
        case "executable": {
            if (typeof value.command !== "string" || value.command.trim().length === 0) {
                throw new Error("upstream.command is required when upstream.kind=executable");
            }
            if (value.args !== undefined && (!Array.isArray(value.args) || value.args.some((item) => typeof item !== "string"))) {
                throw new Error("upstream.args must be an array of strings when provided");
            }
            const cwd = asOptionalString(value.cwd, "upstream.cwd");
            return {
                kind: "executable",
                command: value.command,
                args: value.args ? [...value.args] : [],
                env: normalizeEnv(value.env),
                cwd: cwd ? resolveWorkspacePath(cwd, folder) : undefined,
            };
        }
        case "tcp": {
            if (typeof value.port !== "number" || !Number.isInteger(value.port) || value.port <= 0) {
                throw new Error("upstream.port must be a positive integer when upstream.kind=tcp");
            }
            if (value.host !== undefined && typeof value.host !== "string") {
                throw new Error("upstream.host must be a string when provided");
            }
            return {
                kind: "tcp",
                host: typeof value.host === "string" ? value.host : "127.0.0.1",
                port: value.port,
            };
        }
        case "pipe":
            return normalizePipeTransport(value, folder);
    }
}

export function normalizePiProxyConfig(
    debugConfiguration: vscode.DebugConfiguration,
    folder?: vscode.WorkspaceFolder,
): NormalizedPiProxyConfig {
    if (debugConfiguration.type !== PI_DAP_PROXY_TYPE) {
        throw new Error(`Expected debug configuration type ${PI_DAP_PROXY_TYPE}`);
    }
    if (debugConfiguration.request !== "launch" && debugConfiguration.request !== "attach") {
        throw new Error("pi-dap-proxy requires request to be either 'launch' or 'attach'");
    }
    if (debugConfiguration.dap !== undefined && !isRecord(debugConfiguration.dap)) {
        throw new Error("dap must be an object when provided");
    }

    const mirrorToPi = asOptionalBoolean(debugConfiguration.mirrorToPi, "mirrorToPi") ?? true;
    const name = typeof debugConfiguration.name === "string" && debugConfiguration.name.trim().length > 0
        ? debugConfiguration.name
        : "Pi DAP Proxy";
    const sessionLabel = asOptionalString(debugConfiguration.sessionLabel, "sessionLabel");
    const logFile = asOptionalString(debugConfiguration.logFile, "logFile");

    return {
        request: debugConfiguration.request,
        name,
        upstreamTransport: normalizeUpstreamTransport(debugConfiguration.upstream, folder),
        dapArguments: debugConfiguration.dap ? { ...debugConfiguration.dap } : {},
        mirrorToPi,
        sessionLabel,
        logFile: logFile ? resolveWorkspacePath(logFile, folder) : undefined,
    };
}
