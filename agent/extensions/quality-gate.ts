/**
 * Quality gate extension for Pi.
 *
 * Runs after each turn and does:
 * - change detection from tool results + git delta
 * - VS Code bridge fix-all + save + diagnostics (active polling)
 * - shell checks: semgrep, antislop, trufflehog (plus optional extras)
 * - emits STEER messages with findings
 * - never silently skips: all failures are reported as issues
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as net from "node:net";
import {
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import type {
	ExtensionAPI,
	ToolResultEvent,
} from "@mariozechner/pi-coding-agent";

// ─── Types ──────────────────────────────────────────────────────────────────

interface CheckConfig {
	name: string;
	command: string;
	args?: string[];
	parse?: "semgrep" | "antislop" | "trufflehog" | "trivy" | "json";
	enabled?: boolean;
	required?: boolean;
	appendFiles?: boolean;
	appendCwd?: boolean;
	maxFilesPerRun?: number;
	timeoutMs?: number;
}

interface VscodeGateConfig {
	enabled: boolean;
	applyFixAll: boolean;
	applyFixAllKind: string;
	saveAll: boolean;
	waitDiagnosticsMs: number;
	connectTimeoutMs: number;
	requestTimeoutMs: number;
	saveTimeoutMs: number;
	diagnosticsTimeoutMs: number;
}

interface SonarQubeConfig {
	enabled: boolean;
	url: string;
	token: string;
	projectKey: string;
	scannerPath: string;
	scannerTimeoutMs: number;
	apiTimeoutMs: number;
}

interface QualityGateConfig {
	enabled: boolean;
	fileLimit: number;
	gitEnabled: boolean;
	skipUnavailableCommands: boolean;
	excludePathSegments: string[];
	excludeExtensions: string[];
	commandTimeoutMs: number;
	checks: CheckConfig[];
	vscode: VscodeGateConfig;
	sonarqube: SonarQubeConfig;
}

type SeverityLevel = "error" | "warning" | "info";

interface Issue {
	source: string;
	severity: SeverityLevel;
	message: string;
	file?: string;
	line?: number;
	column?: number;
	raw?: string;
}

interface TurnState {
	cwd: string;
	toolPaths: Set<string>;
	gitRoot: string | null;
	gitBaseline: Set<string>;
	hadBash: boolean;
	warnings: string[];
}

interface BridgeMessage {
	kind: string;
	id?: string;
	ok?: boolean;
	result?: unknown;
	error?: string;
	protocolVersion?: number;
	client?: string;
}

interface ParseResult {
	issues: Issue[];
	warnings: string[];
}

// ─── Default config ─────────────────────────────────────────────────────────

const DEFAULT_CONFIG: QualityGateConfig = {
	enabled: true,
	fileLimit: 250,
	gitEnabled: true,
	skipUnavailableCommands: true,
	excludePathSegments: [
		"node_modules",
		".git",
		".next",
		".nuxt",
		"dist",
		"build",
		"vendor",
		"coverage",
		"tmp",
		"out",
	],
	excludeExtensions: [
		".png",
		".jpg",
		".jpeg",
		".gif",
		".webp",
		".ico",
		".svg",
		".woff",
		".woff2",
		".ttf",
		".eot",
		".mp3",
		".mp4",
		".avi",
		".mov",
		".zip",
		".tar",
		".gz",
		".bz2",
		".7z",
		".rar",
		".pdf",
		".doc",
		".docx",
		".xls",
		".xlsx",
		".exe",
		".dll",
		".so",
		".dylib",
		".o",
		".a",
		".lib",
		".pyc",
		".class",
		".jar",
		".wasm",
		".map",
	],
	commandTimeoutMs: 90_000,
	checks: [
		{
			name: "semgrep",
			command: "semgrep",
			args: ["scan", "--config=auto", "--json", "--error"],
			parse: "semgrep",
			enabled: true,
			required: false,
			appendFiles: true,
			timeoutMs: 120_000,
		},
		{
			name: "antislop",
			command: "antislop",
			args: ["scan", "--format", "json"],
			parse: "antislop",
			enabled: true,
			required: false,
			appendFiles: true,
			timeoutMs: 120_000,
		},
		{
			name: "trufflehog",
			command: "trufflehog",
			args: ["filesystem", "--json"],
			parse: "trufflehog",
			enabled: true,
			required: false,
			appendFiles: true,
			timeoutMs: 120_000,
		},
		{
			name: "trivy",
			command: "trivy",
			args: ["fs", "--scanners", "vuln", "--format", "json", "--severity", "HIGH,CRITICAL"],
			parse: "trivy",
			enabled: true,
			required: false,
			appendFiles: false,
			appendCwd: true,
			timeoutMs: 120_000,
		},
	],
	vscode: {
		enabled: true,
		applyFixAll: true,
		applyFixAllKind: "source.fixAll",
		saveAll: true,
		waitDiagnosticsMs: 20_000,
		connectTimeoutMs: 8_000,
		requestTimeoutMs: 30_000,
		saveTimeoutMs: 20_000,
		diagnosticsTimeoutMs: 15_000,
	},
	sonarqube: {
		enabled: true,
		url: "http://localhost:9000",
		token: "",
		projectKey: "",
		scannerPath: "sonar-scanner",
		scannerTimeoutMs: 120_000,
		apiTimeoutMs: 15_000,
	},
};

type ConfigFile = Partial<Omit<QualityGateConfig, "checks">> & {
	checks?: CheckConfig[];
};

// ─── Utility functions ───────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
	);
}

function getErrorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	try {
		const raw = JSON.stringify(error);
		return raw.length > 0 ? raw : "unknown error";
	} catch {
		return "unknown error";
	}
}

function isStaleExtensionContext(error: unknown): boolean {
	return getErrorMessage(error).includes("extension ctx is stale");
}

function dedupe<T>(items: Iterable<T>): T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const item of items) {
		const key = String(item);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(item);
	}
	return out;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function normalizeToolPath(cwd: string, value: string): string {
	const normalized = value.startsWith("@") ? value.slice(1) : value;
	return isAbsolute(normalized)
		? resolve(normalized)
		: resolve(cwd, normalized);
}

// ─── Config loading ──────────────────────────────────────────────────────────

function isPositiveInt(v: unknown): v is number {
	return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function mergeScalarConfig(base: QualityGateConfig, cfg: ConfigFile): void {
	if (typeof cfg.enabled === "boolean") base.enabled = cfg.enabled;
	if (isPositiveInt(cfg.fileLimit)) base.fileLimit = cfg.fileLimit;
	if (typeof cfg.gitEnabled === "boolean") base.gitEnabled = cfg.gitEnabled;
	if (typeof cfg.skipUnavailableCommands === "boolean") base.skipUnavailableCommands = cfg.skipUnavailableCommands;
	if (isStringArray(cfg.excludePathSegments)) base.excludePathSegments = cfg.excludePathSegments;
	if (isStringArray(cfg.excludeExtensions)) base.excludeExtensions = cfg.excludeExtensions;
	if (isPositiveInt(cfg.commandTimeoutMs)) base.commandTimeoutMs = cfg.commandTimeoutMs;
	mergeSonarqubeConfig(base, cfg);
}

function mergeSonarqubeConfig(base: QualityGateConfig, cfg: ConfigFile): void {
	if (!isRecord(cfg.sonarqube)) return;
	const sq = cfg.sonarqube as Record<string, unknown>;
	if (typeof sq.enabled === "boolean") base.sonarqube.enabled = sq.enabled;
	if (typeof sq.url === "string") base.sonarqube.url = sq.url;
	if (typeof sq.token === "string") base.sonarqube.token = sq.token;
	if (typeof sq.projectKey === "string") base.sonarqube.projectKey = sq.projectKey;
	if (typeof sq.scannerPath === "string") base.sonarqube.scannerPath = sq.scannerPath;
	if (typeof sq.scannerTimeoutMs === "number" && sq.scannerTimeoutMs > 0) base.sonarqube.scannerTimeoutMs = sq.scannerTimeoutMs;
	if (typeof sq.apiTimeoutMs === "number" && sq.apiTimeoutMs > 0) base.sonarqube.apiTimeoutMs = sq.apiTimeoutMs;
}

function mergeVscodeConfig(
	base: VscodeGateConfig,
	vscode: Record<string, unknown>,
): void {
	if (typeof vscode.enabled === "boolean") base.enabled = vscode.enabled;
	if (typeof vscode.applyFixAll === "boolean")
		base.applyFixAll = vscode.applyFixAll;
	if (typeof vscode.applyFixAllKind === "string")
		base.applyFixAllKind = vscode.applyFixAllKind;
	if (typeof vscode.saveAll === "boolean") base.saveAll = vscode.saveAll;
	if (
		typeof vscode.waitDiagnosticsMs === "number" &&
		Number.isInteger(vscode.waitDiagnosticsMs) &&
		vscode.waitDiagnosticsMs > 0
	) {
		base.waitDiagnosticsMs = vscode.waitDiagnosticsMs;
	}
	if (
		typeof vscode.connectTimeoutMs === "number" &&
		Number.isInteger(vscode.connectTimeoutMs) &&
		vscode.connectTimeoutMs > 0
	) {
		base.connectTimeoutMs = vscode.connectTimeoutMs;
	}
	if (
		typeof vscode.requestTimeoutMs === "number" &&
		Number.isInteger(vscode.requestTimeoutMs) &&
		vscode.requestTimeoutMs > 0
	) {
		base.requestTimeoutMs = vscode.requestTimeoutMs;
	}
	if (
		typeof vscode.saveTimeoutMs === "number" &&
		Number.isInteger(vscode.saveTimeoutMs) &&
		vscode.saveTimeoutMs > 0
	) {
		base.saveTimeoutMs = vscode.saveTimeoutMs;
	}
	if (
		typeof vscode.diagnosticsTimeoutMs === "number" &&
		Number.isInteger(vscode.diagnosticsTimeoutMs) &&
		vscode.diagnosticsTimeoutMs > 0
	) {
		base.diagnosticsTimeoutMs = vscode.diagnosticsTimeoutMs;
	}
}

function upsertCheck(
	byName: Map<string, CheckConfig>,
	check: CheckConfig,
): void {
	const existing = byName.get(check.name);
	if (existing) {
		byName.set(check.name, { ...existing, ...check, name: existing.name });
	} else {
		byName.set(check.name, check);
	}
}

function mergeCheckConfigs(
	baseChecks: CheckConfig[],
	cfgChecks: unknown[],
): CheckConfig[] {
	const byName = new Map<string, CheckConfig>(
		baseChecks.map((check) => [check.name, { ...check }]),
	);
	for (const raw of cfgChecks) {
		const check = raw as CheckConfig;
		if (check?.name) upsertCheck(byName, check);
	}
	return [...byName.values()];
}

function mergeConfig(filePath: string): {
	config: QualityGateConfig;
	warnings: string[];
} {
	const warnings: string[] = [];
	const base = structuredClone(DEFAULT_CONFIG);
	if (!existsSync(filePath)) return { config: base, warnings };

	try {
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		if (!isRecord(parsed)) {
			warnings.push(
				`Config file ${filePath} does not contain a JSON object`,
			);
			return { config: base, warnings };
		}

		const cfg = parsed as ConfigFile;
		mergeScalarConfig(base, cfg);

		if (cfg.vscode && isRecord(cfg.vscode)) {
			mergeVscodeConfig(base.vscode, cfg.vscode);
		}

		if (Array.isArray(cfg.checks)) {
			base.checks = mergeCheckConfigs(base.checks, cfg.checks);
		}

		return { config: base, warnings };
	} catch (err) {
		warnings.push(
			`Failed to parse config ${filePath}: ${getErrorMessage(err)}`,
		);
		return { config: base, warnings };
	}
}

function resolveConfig(cwd: string): {
	config: QualityGateConfig;
	warnings: string[];
} {
	const candidate = join(cwd, ".pi", "quality-gate.json");
	if (!existsSync(candidate)) return { config: DEFAULT_CONFIG, warnings: [] };
	return mergeConfig(candidate);
}

// ─── File filtering ──────────────────────────────────────────────────────────

function shouldSkipFile(
	filePath: string,
	cwd: string,
	config: QualityGateConfig,
): boolean {
	const ext = extname(filePath).toLowerCase();
	if (config.excludeExtensions.includes(ext)) return true;
	const rel = relative(cwd, filePath).replaceAll("\\", "/");
	if (rel.startsWith("..")) return true;
	const segments = new Set(rel.split("/"));
	return config.excludePathSegments.some((segment) => segments.has(segment));
}

// ─── Tokenization & bash inference ───────────────────────────────────────────

function tokenizeCommand(command: string): string[] {
	const rawTokens = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
	return rawTokens.map((token) => {
		const isQuoted =
			(token.startsWith('"') && token.endsWith('"')) ||
			(token.startsWith("'") && token.endsWith("'"));
		return isQuoted ? token.slice(1, -1) : token;
	});
}

function isRedirectOperator(token: string): boolean {
	const simpleRedirects = new Set([">", ">>", "2>", "1>", "&>", "&>>", "2>>"]);
	if (simpleRedirects.has(token)) return true;
	// Match digit-prefixed redirects: 3>, 4>>, etc.
	if (token.length < 2) return false;
	const firstChar = token.charAt(0);
	if (firstChar < "0" || firstChar > "9") return false;
	const rest = token.slice(1);
	return rest === ">" || rest === ">>";
}

function collectRedirectPaths(tokens: string[], cwd: string): string[] {
	const out: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token) continue;
		if (isRedirectOperator(token) && i + 1 < tokens.length) {
			out.push(normalizeToolPath(cwd, tokens[i + 1]));
		}
	}
	return out;
}

function collectCommandPaths(
	cmd: string,
	args: string[],
	cwd: string,
): string[] {
	const out: string[] = [];

	if (cmd === "touch" || cmd === "mkdir" || cmd === "rmdir" || cmd === "tee") {
		for (const arg of args) {
			if (arg.includes("/") || arg.includes(".")) {
				out.push(normalizeToolPath(cwd, arg));
			}
		}
		return out;
	}

	if (
		(cmd === "cp" || cmd === "mv" || cmd === "install") &&
		args.length >= 2
	) {
		for (const arg of args.slice(1)) {
			out.push(normalizeToolPath(cwd, arg));
		}
	}

	return out;
}

function inferBashModifiedPaths(command: string, cwd: string): string[] {
	const tokens = tokenizeCommand(command);
	const out: string[] = [...collectRedirectPaths(tokens, cwd)];

	if (tokens.length === 0) return out;

	const cmd = tokens[0];
	const args = tokens
		.slice(1)
		.filter((value) => !value.startsWith("-") && value.length > 0);

	if (args.length > 0) {
		out.push(...collectCommandPaths(cmd, args, cwd));
	}

	return out;
}

// ─── Git helpers ─────────────────────────────────────────────────────────────

async function getGitRoot(
	pi: ExtensionAPI,
	cwd: string,
): Promise<{ root: string | null; error?: string }> {
	try {
		const result = await pi.exec(
			"git",
			["-C", cwd, "rev-parse", "--show-toplevel"],
			{ timeout: 8_000 },
		);
		if (result.code !== 0) {
			return {
				root: null,
				error: `git rev-parse failed (exit code ${result.code})`,
			};
		}
		const root = result.stdout.trim();
		return { root: root.length > 0 ? root : null };
	} catch (err) {
		return { root: null, error: getErrorMessage(err) };
	}
}

function isDeletionStatus(status: string): boolean {
	return status === "D " || status === " D";
}

function isRenameOrCopyStatus(status: string): boolean {
	return status.startsWith("R") || status.startsWith("C");
}

function parseGitStatusPorcelainZ(output: string): string[] {
	const parts = output.split("\0");
	const files: string[] = [];
	for (let i = 0; i < parts.length; i += 1) {
		const entry = parts[i];
		if (!entry || entry.length < 4) continue;
		const status = entry.slice(0, 2);
		// Skip entries that are purely deletions (no content to scan)
		if (isDeletionStatus(status) && !isRenameOrCopyStatus(status)) {
			continue;
		}
		const filePath = entry.slice(3);
		if (filePath) files.push(filePath);
		if (isRenameOrCopyStatus(status)) {
			i += 1;
			const newPath = parts[i];
			if (newPath) files.push(newPath);
		}
	}
	return files;
}

async function gitStatusFiles(
	pi: ExtensionAPI,
	root: string,
): Promise<{ files: Set<string> | null; error?: string }> {
	try {
		const result = await pi.exec(
			"git",
			[
				"-C",
				root,
				"status",
				"--porcelain=v1",
				"-z",
				"--untracked-files=all",
			],
			{ timeout: 12_000 },
		);
		if (result.code !== 0) {
			return {
				files: null,
				error: `git status failed (exit code ${result.code})`,
			};
		}
		return { files: new Set(parseGitStatusPorcelainZ(result.stdout)) };
	} catch (err) {
		return { files: null, error: getErrorMessage(err) };
	}
}

function diffSet(before: Set<string>, after: Set<string>): Set<string> {
	const out = new Set<string>();
	for (const file of after) {
		if (!before.has(file)) out.add(file);
	}
	return out;
}

// ─── VS Code bridge client ───────────────────────────────────────────────────

interface BridgeConfig {
	version: number;
	endpoint: {
		transport: "socket" | "tcp";
		path?: string;
		host?: string;
		port?: number;
	};
}

class VscodeBridgeClient {
	private socket: net.Socket | null = null;
	private buffer = "";
	private connected = false;
	private readonly pending = new Map<
		string,
		{ resolve: (value: unknown) => void; reject: (err: Error) => void }
	>();

	constructor(
		private readonly config: BridgeConfig,
		private readonly cwd: string,
	) {}

	isConnected(): boolean {
		return this.connected;
	}

	private createSocket(): net.Socket {
		const endpoint = this.config.endpoint;
		if (endpoint.transport === "tcp") {
			return net.createConnection({
				host: endpoint.host ?? "127.0.0.1",
				port: endpoint.port ?? 0,
			});
		}
		return net.createConnection({ path: endpoint.path ?? "" });
	}

	private processMessage(
		message: BridgeMessage,
		settle: () => boolean,
		cleanup: () => void,
		resolve: () => void,
	): void {
		if (message.kind === "hello") {
			if (!settle()) return;
			this.connected = true;
			cleanup();
			resolve();
		} else if (message.kind === "response" && message.id) {
			const pending = this.pending.get(message.id);
			if (!pending) return;
			this.pending.delete(message.id);
			if (message.ok) {
				pending.resolve(message.result);
			} else {
				pending.reject(
					new Error(
						typeof message.error === "string"
							? message.error
							: "bridge request failed",
					),
				);
			}
		}
	}

	private handleData(
		chunk: Buffer,
		settle: () => boolean,
		cleanup: () => void,
		resolve: () => void,
	): void {
		this.buffer += chunk.toString("utf8");
		let idx = this.buffer.indexOf("\n");
		while (idx >= 0) {
			const raw = this.buffer.slice(0, idx).trim();
			this.buffer = this.buffer.slice(idx + 1);
			if (raw.length > 0) {
				try {
					const message = JSON.parse(raw) as BridgeMessage;
					this.processMessage(message, settle, cleanup, resolve);
				} catch {
					// ignore malformed messages
				}
			}
			idx = this.buffer.indexOf("\n");
		}
	}

	async connect(timeoutMs: number): Promise<void> {
		if (this.connected && this.socket) return;

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const settle = (): boolean => {
				if (settled) return false;
				settled = true;
				return true;
			};

			const socket = this.createSocket();
			this.socket = socket;

			const timer = setTimeout(() => {
				if (!settle()) return;
				const timeoutErr = new Error(
					`VS Code bridge connect timeout (${timeoutMs}ms)`,
				);
				cleanup();
				socket.destroy(timeoutErr);
				reject(timeoutErr);
			}, timeoutMs);

			const cleanup = () => {
				clearTimeout(timer);
			};

			socket.once("connect", () => {
				socket.write(
					`${JSON.stringify({
						kind: "hello",
						protocolVersion: 1,
						client: "pi-extension",
						cwd: this.cwd,
					})}\n`,
				);
			});

			socket.on("data", (chunk: Buffer) => {
				this.handleData(chunk, settle, cleanup, resolve);
			});

			socket.on("error", (error: Error) => {
				if (settle()) {
					cleanup();
					reject(
						error instanceof Error
							? error
							: new Error(String(error)),
					);
				}
				// Always clean up state on error (both pre- and post-handshake)
				this.connected = false;
				this.socket = null;
				const pendingError = new Error(
					`VS Code bridge error: ${getErrorMessage(error)}`,
				);
				for (const entry of this.pending.values()) {
					entry.reject(pendingError);
				}
				this.pending.clear();
				socket.destroy();
			});

			socket.on("close", () => {
				const wasPreHandshake = settle();
				if (wasPreHandshake) {
					cleanup();
					reject(
						new Error("VS Code bridge disconnected before hello"),
					);
				}
				// Always clean up state (both pre- and post-handshake)
				this.connected = false;
				this.socket = null;
				const pendingError = new Error(
					"VS Code bridge disconnected",
				);
				for (const entry of this.pending.values()) {
					entry.reject(pendingError);
				}
				this.pending.clear();
			});
		});
	}

	async request<T>(
		method: string,
		params: unknown,
		timeoutMs: number,
	): Promise<T> {
		const socket = this.socket;
		if (!this.connected || !socket) {
			throw new Error("VS Code bridge not connected");
		}
		const id = randomUUID();
		const payload = { kind: "request", id, method, params };
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(
					new Error(`VS Code bridge request timed out: ${method}`),
				);
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value as T);
				},
				reject: (err) => {
					clearTimeout(timer);
					reject(err);
				},
			});
			socket.write(`${JSON.stringify(payload)}\n`);
		});
	}

	disconnect(): void {
		if (!this.socket) return;
		try {
			this.socket.destroy();
		} catch {
			// ignore
		}
		this.socket = null;
		this.connected = false;
		for (const entry of this.pending.values()) {
			entry.reject(new Error("VS Code bridge disconnected"));
		}
		this.pending.clear();
	}
}

// ──�� Bridge config discovery ─────────────────────────────────────────────────

function validateSocketEndpoint(
	parsed: BridgeConfig,
): void {
	const path = parsed.endpoint.path;
	if (typeof path !== "string" || path.length === 0) {
		throw new Error("Invalid bridge endpoint path");
	}
}

function validateTcpEndpoint(
	parsed: BridgeConfig,
): void {
	const host = parsed.endpoint.host;
	if (host !== undefined && typeof host !== "string") {
		throw new Error("Invalid bridge endpoint host");
	}
	const port = parsed.endpoint.port;
	if (typeof port !== "number" || !Number.isInteger(port) || port <= 0) {
		throw new Error("Invalid bridge endpoint port");
	}
}

function parseBridgeConfig(raw: string): BridgeConfig {
	const parsed = JSON.parse(raw) as BridgeConfig;
	if (!isRecord(parsed)) throw new Error("Invalid bridge config");
	if (typeof parsed.version !== "number")
		throw new Error("Missing bridge version");
	if (!isRecord(parsed.endpoint))
		throw new Error("Invalid bridge endpoint");

	const isSocket = parsed.endpoint.transport === "socket";
	const isTcp = parsed.endpoint.transport === "tcp";
	if (!isSocket && !isTcp) {
		throw new Error("Invalid bridge endpoint transport");
	}

	if (isSocket) validateSocketEndpoint(parsed);
	if (isTcp) validateTcpEndpoint(parsed);

	return parsed;
}

function discoverBridgeConfig(cwd: string): {
	config: BridgeConfig | null;
	error?: string;
} {
	let current = resolve(cwd);
	while (true) {
		const candidate = join(current, ".pi", "vscode-bridge.json");
		if (existsSync(candidate)) {
			try {
				return {
					config: parseBridgeConfig(
						readFileSync(candidate, "utf8"),
					),
				};
			} catch (err) {
				return {
					config: null,
					error: `Invalid bridge config at ${candidate}: ${getErrorMessage(err)}`,
				};
			}
		}
		const parent = dirname(current);
		if (parent === current) {
			return { config: null, error: "No .pi/vscode-bridge.json found in any parent directory" };
		}
		current = parent;
	}
}

let bridgeClient: VscodeBridgeClient | null = null;

function getBridgeClient(cwd: string): {
	client: VscodeBridgeClient | null;
	reason?: string;
} {
	// Discard stale disconnected client
	if (bridgeClient && !bridgeClient.isConnected()) {
		bridgeClient.disconnect();
		bridgeClient = null;
	}

	const { config: bridgeConfig, error: discoveryError } =
		discoverBridgeConfig(cwd);
	if (!bridgeConfig) {
		if (bridgeClient) {
			bridgeClient.disconnect();
			bridgeClient = null;
		}
		return {
			client: null,
			reason: discoveryError ?? "No bridge configuration found",
		};
	}

	// Reuse existing connected client
	if (bridgeClient) {
		return { client: bridgeClient };
	}

	// Note: connect is async but getBridgeClient is sync.
	// Connection is established lazily on first request.
	// This is acceptable because the client handles reconnection.
	const client = new VscodeBridgeClient(bridgeConfig, cwd);
	bridgeClient = client;
	return { client };
}

async function ensureBridgeConnected(
	cwd: string,
	timeoutMs: number,
): Promise<{ client: VscodeBridgeClient | null; reason?: string }> {
	const { client, reason } = getBridgeClient(cwd);
	if (!client) return { client: null, reason };
	if (client.isConnected()) return { client };

	try {
		await client.connect(timeoutMs);
		return { client };
	} catch (err) {
		client.disconnect();
		bridgeClient = null;
		return {
			client: null,
			reason: `Bridge connection failed: ${getErrorMessage(err)}`,
		};
	}
}

// ─── Diagnostics helpers ─────────────────────────────────────────────────────

interface BridgeFile {
	path: string;
	diagnostics: {
		message?: string;
		severity?: number | string;
		range?: {
			start?: {
				line?: number;
				character?: number;
			};
		};
	}[];
}

function severityFromCode(value: unknown): SeverityLevel {
	if (typeof value === "number") {
		// VS Code severity: 0 = Error, 1 = Warning, 2 = Information, 3 = Hint
		if (value === 0) return "error";
		if (value === 1) return "warning";
		return "info";
	}
	if (typeof value === "string") {
		const normalized = value.toLowerCase();
		if (normalized.startsWith("err")) return "error";
		if (normalized.startsWith("warn")) return "warning";
	}
	return "info";
}

function parseVscodeDiagnostics(result: {
	diagnostics: BridgeFile[];
}): Issue[] {
	const issues: Issue[] = [];
	for (const file of result.diagnostics ?? []) {
		for (const diagnostic of file.diagnostics ?? []) {
			const rangeStart = diagnostic.range?.start;
			issues.push({
				source: "vscode-diagnostics",
				severity: severityFromCode(diagnostic.severity),
				file: file.path,
				line:
					typeof rangeStart?.line === "number"
						? rangeStart.line + 1
						: undefined,
				column:
					typeof rangeStart?.character === "number"
						? rangeStart.character + 1
						: undefined,
				message:
					typeof diagnostic.message === "string" &&
					diagnostic.message.length > 0
						? diagnostic.message
						: "Diagnostic reported",
				raw: JSON.stringify(diagnostic),
			});
		}
	}
	return issues;
}

async function collectFileDiagnostics(
	bridge: VscodeBridgeClient,
	files: string[],
	timeoutMs: number,
): Promise<Issue[]> {
	const issues: Issue[] = [];
	for (const file of files) {
		try {
			const result = await bridge.request<{ diagnostics: BridgeFile[] }>(
				"diagnostics.get",
				{ path: file },
				timeoutMs,
			);
			issues.push(...parseVscodeDiagnostics(result));
		} catch (err) {
			issues.push({
				source: "vscode-diagnostics",
				severity: "warning",
				file,
				message: `Failed to collect diagnostics: ${getErrorMessage(err)}`,
				raw: String(err),
			});
		}
	}
	return issues;
}

// ─── Active diagnostics polling ──────────────────────────────────────────────

const DIAGNOSTICS_POLL_INTERVAL_MS = 500;
const DIAGNOSTICS_STABLE_THRESHOLD = 3;

async function pollDiagnostics(
	bridge: VscodeBridgeClient,
	files: string[],
	config: QualityGateConfig,
): Promise<ParseResult> {
	const warnings: string[] = [];
	const deadline = Date.now() + config.vscode.waitDiagnosticsMs;
	let lastSnapshot = "";
	let stableCount = 0;

	while (Date.now() < deadline) {
		await sleep(DIAGNOSTICS_POLL_INTERVAL_MS);
		const current = await collectFileDiagnostics(
			bridge,
			files,
			config.vscode.diagnosticsTimeoutMs,
		);
		const snapshot = JSON.stringify(current.map((i) => i.raw));

		if (snapshot === lastSnapshot) {
			stableCount++;
			if (stableCount >= DIAGNOSTICS_STABLE_THRESHOLD) {
				return { issues: current, warnings };
			}
		} else {
			stableCount = 0;
			lastSnapshot = snapshot;
		}
	}

	warnings.push(
		`Diagnostics did not settle within ${config.vscode.waitDiagnosticsMs}ms; returning last snapshot.`,
	);
	const finalIssues = await collectFileDiagnostics(
		bridge,
		files,
		config.vscode.diagnosticsTimeoutMs,
	);
	return { issues: finalIssues, warnings };
}

// ─── Shell check parsers ──────────────��───�����────────────────────���──��───────�������──

function parseSemgrep(output: string): ParseResult {
	const warnings: string[] = [];
	if (!output.trim()) return { issues: [], warnings };

	try {
		const parsed = JSON.parse(output) as {
			results?: Array<{
				path?: string;
				check_id?: string;
				message?: string;
				start?: { line?: number; col?: number };
				rule?: { name?: string };
			}>;
		};
		if (!Array.isArray(parsed?.results)) {
			warnings.push("Semgrep output missing 'results' array");
			return { issues: [], warnings };
		}
		return {
			issues: parsed.results.map((result) => ({
				source: "semgrep",
				severity: "warning",
				file: result.path,
				line: result.start?.line,
				column: result.start?.col,
				message:
					result.message ??
					result.check_id ??
					result.rule?.name ??
					"Semgrep finding",
				raw: JSON.stringify(result),
			})),
			warnings,
		};
	} catch (err) {
		warnings.push(
			`Failed to parse semgrep output: ${getErrorMessage(err)}`,
		);
		return { issues: [], warnings };
	}
}

function antislopSeverity(severity: unknown): SeverityLevel {
	if (typeof severity !== "string") return "info";
	if (severity === "high") return "error";
	if (severity === "medium") return "warning";
	return "info";
}

function antislopFile(item: Record<string, unknown>): string | undefined {
	if (typeof item.file === "string") {
		return item.file;
	}
	if (typeof item.path === "string") {
		return item.path;
	}
}

function antislopMessage(item: Record<string, unknown>): string {
	if (typeof item.message === "string" && item.message.trim()) {
		return item.message.trim();
	}
	if (typeof item.match_text === "string") {
		return `Match: ${item.match_text}`;
	}
	if (typeof item.category === "string") {
		return `Category: ${item.category}`;
	}
	return "Antislop finding";
}

function parseAntislopFindings(
	findings: unknown[],
): Issue[] {
	return findings.filter(isRecord).map((item) => ({
		source: "antislop",
		severity: antislopSeverity(item.severity),
		file: antislopFile(item),
		line:
			typeof item.line === "number" ? item.line : undefined,
		column:
			typeof item.column === "number" ? item.column : undefined,
		message: antislopMessage(item),
		raw: JSON.stringify(item),
	}));
}

function parseAntislopArray(items: unknown[]): Issue[] {
	const issues: Issue[] = [];
	for (const raw of items) {
		if (!isRecord(raw)) continue;
		issues.push({
			source: "antislop",
			severity: "warning",
			file: typeof raw.path === "string" ? raw.path : undefined,
			line:
				typeof raw.line === "number" ? raw.line : undefined,
			column:
				typeof raw.column === "number"
					? raw.column
					: undefined,
			message:
				typeof raw.message === "string" && raw.message.trim()
					? raw.message.trim()
					: "Antislop finding",
			raw: JSON.stringify(raw),
		});
	}
	return issues;
}

function parseAntislop(output: string): ParseResult {
	const warnings: string[] = [];
	if (!output.trim()) return { issues: [], warnings };

	try {
		const parsed = JSON.parse(output);

		if (isRecord(parsed) && Array.isArray(parsed.findings)) {
			return {
				issues: parseAntislopFindings(parsed.findings),
				warnings,
			};
		}

		if (Array.isArray(parsed)) {
			const issues = parseAntislopArray(parsed);
			if (issues.length > 0) return { issues, warnings };
		}
	} catch (err) {
		warnings.push(
			`Failed to parse antislop output: ${getErrorMessage(err)}`,
		);
	}

	return { issues: [], warnings };
}

function resolveTrufflehogFile(
	parsed: Record<string, unknown>,
	sourceMeta: Record<string, unknown> | undefined,
): string | undefined {
	if (typeof parsed.path === "string") {
		return parsed.path;
	}
	if (typeof parsed.Path === "string") {
		return parsed.Path;
	}
	if (sourceMeta && typeof sourceMeta.file === "string") {
		return sourceMeta.file;
	}
}

function resolveTrufflehogDetector(
	parsed: Record<string, unknown>,
): string {
	if (typeof parsed.DetectorName === "string") {
		return parsed.DetectorName;
	}
	if (
		typeof parsed.DetectorType === "string" ||
		typeof parsed.DetectorType === "number"
	) {
		return String(parsed.DetectorType);
	}
	return "unknown";
}

function isTrufflehogLogLine(parsed: Record<string, unknown>): boolean {
	return typeof parsed.level === "string" && typeof parsed.msg === "string";
}

function isTrufflehogFinding(parsed: Record<string, unknown>): boolean {
	return parsed.DetectorType !== undefined || parsed.DetectorName !== undefined;
}

function parseTrufflehogLine(line: string): Issue | undefined {
	const trimmed = line.trim();
	if (trimmed.length === 0) return;

	let parsed: Record<string, unknown>;
	try {
		const raw = JSON.parse(trimmed);
		if (!isRecord(raw)) return;
		parsed = raw;
	} catch {
		return;
	}

	if (isTrufflehogLogLine(parsed) || !isTrufflehogFinding(parsed)) {
		return;
	}

	const sourceMeta = isRecord(parsed.SourceMetadata)
		? parsed.SourceMetadata
		: undefined;
	const detector = resolveTrufflehogDetector(parsed);
	const verified = parsed.Verified === true;
	const severity: SeverityLevel = verified ? "error" : "warning";

	return {
		source: "trufflehog",
		severity,
		file: resolveTrufflehogFile(parsed, sourceMeta),
		line: typeof sourceMeta?.line === "number" ? sourceMeta.line : undefined,
		message: verified
			? `Verified secret detected (${detector})`
			: `Potential secret detected (${detector})`,
		raw: trimmed,
	};
}

function parseTrufflehog(output: string): ParseResult {
	const warnings: string[] = [];
	if (!output.trim()) return { issues: [], warnings };

	const issues: Issue[] = [];
	for (const line of output.split(/\r?\n/)) {
		const issue = parseTrufflehogLine(line);
		if (issue) issues.push(issue);
	}
	return { issues, warnings };
}

function parseGeneric(output: string, source: string): ParseResult {
	return {
		issues: output
			.split(/\r?\n/)
			.filter((line) => line.trim().length > 0)
			.slice(0, 25)
			.map((line) => ({
				source,
				severity: "warning" as const,
				message: line.slice(0, 500),
				raw: line,
			})),
		warnings: [],
	};
}

// Trivy SCA — map trivy severity to quality gate severity
function trivySeverity(sev: string): SeverityLevel {
	if (sev === "CRITICAL" || sev === "HIGH") return "error";
	if (sev === "MEDIUM") return "warning";
	return "info";
}

function trivyVulnToIssue(vuln: Record<string, unknown>, target: string): Issue {
	const vulnId = typeof vuln.VulnerabilityID === "string" ? vuln.VulnerabilityID : "UNKNOWN";
	const pkgName = typeof vuln.PkgName === "string" ? vuln.PkgName : "unknown-package";
	const installed = typeof vuln.InstalledVersion === "string" ? vuln.InstalledVersion : "?";
	const fixed = typeof vuln.FixedVersion === "string" ? vuln.FixedVersion : undefined;
	const title = typeof vuln.Title === "string" ? vuln.Title : vulnId;
	const sev = typeof vuln.Severity === "string" ? vuln.Severity : "UNKNOWN";
	const fixNote = fixed ? ` (fix: ${fixed})` : " (no fix available)";

	return {
		source: "trivy",
		severity: trivySeverity(sev),
		file: target,
		message: `${vulnId}: ${pkgName}@${installed}${fixNote} — ${title}`,
		raw: JSON.stringify(vuln),
	};
}

function parseTrivyResult(result: Record<string, unknown>): Issue[] {
	const target = typeof result.Target === "string" ? result.Target : "unknown";
	const vulns = Array.isArray(result.Vulnerabilities) ? result.Vulnerabilities : [];
	const issues: Issue[] = [];
	for (const vuln of vulns) {
		if (!isRecord(vuln)) continue;
		issues.push(trivyVulnToIssue(vuln, target));
	}
	return issues;
}

function parseTrivy(output: string): ParseResult {
	const warnings: string[] = [];
	if (!output.trim()) return { issues: [], warnings };

	let report: Record<string, unknown>;
	try {
		const raw = JSON.parse(output);
		if (!isRecord(raw)) return { issues: [], warnings };
		report = raw;
	} catch {
		return {
			issues: [],
			warnings: output
				.split(/\r?\n/)
				.filter((l) => l.trim().length > 0)
				.slice(0, 5)
				.map((l) => `trivy: ${l.slice(0, 300)}`),
		};
	}

	const results = Array.isArray(report.Results) ? report.Results : [];
	const issues: Issue[] = [];
	for (const result of results) {
		if (!isRecord(result)) continue;
		issues.push(...parseTrivyResult(result));
	}
	return { issues, warnings };
}

function parseCheckOutput(
	check: CheckConfig,
	output: string,
): ParseResult {
	switch (check.parse) {
		case "semgrep":
			return parseSemgrep(output);
		case "antislop":
			return parseAntislop(output);
		case "trufflehog":
			return parseTrufflehog(output);
		case "trivy":
			return parseTrivy(output);
		case "json":
			return parseGeneric(output, check.name);
		default:
			return parseGeneric(output, check.name);
	}
}

// ─── Check execution ─────────────────────────────────────────────────────────

function chunk<T>(items: T[], size: number): T[][] {
	if (size <= 0) return [items];
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		out.push(items.slice(i, i + size));
	}
	return out;
}

function resolveCheckSeverity(
	skipUnavailable: boolean,
	check: CheckConfig,
): SeverityLevel {
	if (skipUnavailable) return "info";
	return check.required ? "error" : "warning";
}

async function executeCheckGroups(
	pi: ExtensionAPI,
	check: CheckConfig,
	groups: string[][],
	cwd: string,
	signal: AbortSignal | undefined,
	timeout: number,
): Promise<{ output: string; stderr: string; lastCode: number; unavailable: boolean }> {
	let output = "";
	let stderr = "";
	let lastCode = 0;

	for (const group of groups) {
		const args = [...(check.args ?? []), ...group, ...(check.appendCwd ? [cwd] : [])];
		const result = await pi.exec(check.command, args, {
			cwd,
			timeout,
			signal,
		});
		lastCode = result.code;
		output += result.stdout;
		stderr += result.stderr;
		if (lastCode === 127) {
			return { output, stderr, lastCode, unavailable: true };
		}
	}

	return { output, stderr, lastCode, unavailable: false };
}

async function runOneCheck(
	pi: ExtensionAPI,
	check: CheckConfig,
	files: string[],
	cwd: string,
	signal: AbortSignal | undefined,
	configDefaultTimeout: number,
	skipUnavailable: boolean,
): Promise<Issue[]> {
	if (check.enabled === false) return [];
	if (!check.command) return [];

	const timeout = check.timeoutMs ?? configDefaultTimeout;
	const maxFiles = check.maxFilesPerRun ?? 100;
	const groups =
		check.appendFiles === false ? [[]] : chunk(files, maxFiles);

	let execResult: { output: string; stderr: string; lastCode: number; unavailable: boolean };
	try {
		execResult = await executeCheckGroups(
			pi, check, groups, cwd, signal, timeout,
		);
	} catch (err) {
		return [{
			source: check.name,
			severity: check.required ? "error" : "warning",
			message: `Check "${check.name}" execution failed: ${getErrorMessage(err)}`,
			raw: getErrorMessage(err),
		}];
	}

	if (execResult.unavailable) {
		const severity = resolveCheckSeverity(skipUnavailable, check);
		return [
			{
				source: check.name,
				severity,
				message: `Check "${check.name}" skipped: command "${check.command}" not found in PATH.`,
				raw: `${execResult.output}\n${execResult.stderr}`,
			},
		];
	}

	// Parse only stdout for structured output; stderr may contain logs that break JSON parsing
	const { issues, warnings } = parseCheckOutput(
		check,
		execResult.output,
	);
	const allIssues = [...issues];

	// Surface parse warnings as issues
	for (const warning of warnings) {
		allIssues.push({
			source: check.name,
			severity: "info",
			message: warning,
			raw: warning,
		});
	}

	if (allIssues.length > 0) return allIssues;

	if (execResult.lastCode !== 0) {
		return [
			{
				source: check.name,
				severity: check.required ? "error" : "warning",
				message: `${check.name} exited with code ${String(execResult.lastCode)} but returned no parsable findings.`,
				raw: `${execResult.output}\n${execResult.stderr}`.slice(0, 3000),
			},
		];
	}

	return [];
}

async function runShellChecks(
	pi: ExtensionAPI,
	files: string[],
	config: QualityGateConfig,
	cwd: string,
	signal: AbortSignal | undefined,
): Promise<Issue[]> {
	const out: Issue[] = [];
	for (const check of config.checks) {
		if (files.length === 0) continue;
		const issues = await runOneCheck(
			pi,
			check,
			files,
			cwd,
			signal,
			config.commandTimeoutMs,
			config.skipUnavailableCommands,
		);
		out.push(...issues);
	}
	return out;
}

// ─── VS Code quality gate ────────────────────────────────────────────────────

async function runVscodeQuality(
	bridge: VscodeBridgeClient,
	files: string[],
	config: QualityGateConfig,
): Promise<Issue[]> {
	const issues: Issue[] = [];
	if (!config.vscode.enabled) return issues;

	// Apply fix-all
	if (config.vscode.applyFixAll) {
		for (const file of files) {
			try {
				await bridge.request<unknown>(
					"language.applyCodeActions",
					{
						path: file,
						kind: config.vscode.applyFixAllKind,
					},
					config.vscode.requestTimeoutMs,
				);
			} catch (error) {
				issues.push({
					source: "vscode-fixall",
					severity: "info",
					file,
					message: `Fix-all failed: ${getErrorMessage(error)}`,
					raw: String(error),
				});
			}
		}
	}

	// Save all
	if (config.vscode.saveAll) {
		try {
			await bridge.request<unknown>(
				"workspace.saveAll",
				undefined,
				config.vscode.saveTimeoutMs,
			);
		} catch (error) {
			issues.push({
				source: "vscode-save",
				severity: "info",
				message: `Save-all failed: ${getErrorMessage(error)}`,
				raw: String(error),
			});
		}
	}

	// Active diagnostics polling
	const { issues: diagIssues, warnings: diagWarnings } =
		await pollDiagnostics(bridge, files, config);
	issues.push(...diagIssues);

	for (const warning of diagWarnings) {
		issues.push({
			source: "vscode-diagnostics",
			severity: "warning",
			message: warning,
			raw: warning,
		});
	}

	return issues;
}

// ─── SonarQube integration ───────────────────────────────────────���────────────

interface SonarQubeIssue {
	key: string;
	component: string;
	line?: number;
	message: string;
	severity: string;
	rule: string;
	type?: string;
	status?: string;
	issueStatus?: string;
	resolved?: boolean;
}

function isOpenSonarIssue(issue: SonarQubeIssue): boolean {
	if (issue.resolved === true) return false;
	if (issue.status === "CLOSED") return false;
	if (issue.issueStatus === "FIXED") return false;
	return true;
}

async function runSonarScanner(
	pi: ExtensionAPI,
	config: SonarQubeConfig,
	cwd: string,
	signal: AbortSignal | undefined,
): Promise<{ success: boolean; error?: string }> {
	if (!config.token || !config.projectKey) {
		return { success: false, error: "SonarQube token or projectKey not configured" };
	}

	// Discover sonar-project.properties or sonar-scanner project settings
	const scannerArgs = [
		`-Dsonar.host.url=${config.url}`,
		`-Dsonar.login=${config.token}`,
		`-Dsonar.scm.disabled=true`,
	];

	try {
		const result = await pi.exec(config.scannerPath, scannerArgs, {
			cwd,
			timeout: config.scannerTimeoutMs,
			signal,
		});

		if (result.code === 127) {
			return { success: false, error: `sonar-scanner not found in PATH` };
		}

		if (result.code !== 0) {
			return { success: false, error: `sonar-scanner exited with code ${result.code}: ${result.stderr.slice(0, 500)}` };
		}

		return { success: true };
	} catch (err) {
		return { success: false, error: `sonar-scanner failed: ${getErrorMessage(err)}` };
	}
}

function mapSonarSeverity(severity: string): SeverityLevel {
	if (severity === "BLOCKER" || severity === "CRITICAL") return "error";
	if (severity === "MAJOR") return "warning";
	return "info";
}

async function fetchSonarQubeIssues(
	config: SonarQubeConfig,
	changedFiles: string[],
	cwd: string,
): Promise<Issue[]> {
	const issues: Issue[] = [];

	// Build component filters for changed files
	const fileComponents = changedFiles
		.map((file) => {
			const rel = relative(cwd, file).replaceAll("\\", "/");
			return `${config.projectKey}:${rel}`;
		})
		.filter((c) => !c.includes(".."));

	if (fileComponents.length === 0) return issues;

	// Query SonarQube API for unresolved issues in changed files.
	// Without resolved=false, SonarQube also returns CLOSED/FIXED historical
	// issues, which makes the gate report problems that the latest scan fixed.
	const componentsParam = fileComponents.join(",");
	const url = `${config.url}/api/issues/search?componentKeys=${encodeURIComponent(componentsParam)}&resolved=false&ps=100`;

	try {
		const response = await fetch(url, {
			headers: {
				Authorization: `Bearer ${config.token}`,
			},
			signal: AbortSignal.timeout(config.apiTimeoutMs),
		});

		if (!response.ok) {
			issues.push({
				source: "sonarqube",
				severity: "warning",
				message: `SonarQube API returned ${response.status}: ${response.statusText}`,
			});
			return issues;
		}

		const data = await response.json() as {
			issues?: SonarQubeIssue[];
			total?: number;
		};

		for (const sqIssue of data.issues ?? []) {
			if (!isOpenSonarIssue(sqIssue)) continue;
			const component = sqIssue.component?.replace(`${config.projectKey}:`, "") ?? "";
			const severity: SeverityLevel = mapSonarSeverity(sqIssue.severity);
			issues.push({
				source: "sonarqube",
				severity,
				file: component || undefined,
				line: sqIssue.line,
				column: undefined,
				message: `${sqIssue.rule} ${sqIssue.message}`,
				raw: JSON.stringify(sqIssue),
			});
		}
	} catch (err) {
		issues.push({
			source: "sonarqube",
			severity: "info",
			message: `SonarQube API query failed: ${getErrorMessage(err)}`,
		});
	}

	return issues;
}

async function runSonarQubeCheck(
	pi: ExtensionAPI,
	changedFiles: string[],
	config: SonarQubeConfig,
	cwd: string,
	signal: AbortSignal | undefined,
): Promise<Issue[]> {
	if (!config.enabled) return [];

	// Run the scanner
	const scanResult = await runSonarScanner(pi, config, cwd, signal);

	if (!scanResult.success) {
		return [{
			source: "sonarqube",
			severity: "info",
			message: scanResult.error ?? "SonarQube scan failed",
		}];
	}

	// Query the API for issues on changed files
	return fetchSonarQubeIssues(config, changedFiles, cwd);
}

// ─── Formatting ──────────────────────────────────────────────────────────────

function formatMessage(issues: Issue[]): string {
	const counts = {
		error: issues.filter((issue) => issue.severity === "error").length,
		warning: issues.filter((issue) => issue.severity === "warning").length,
		info: issues.filter((issue) => issue.severity === "info").length,
	};
	const lines: string[] = [
		`⚠️ Quality gate found **${issues.length}** issue(s) across edited files (${counts.error} error(s), ${counts.warning} warning(s), ${counts.info} info(s)).`,
		"",
		"## Top findings",
	];
	for (const issue of issues.slice(0, 60)) {
		const location = [
			issue.file ?? "(unknown)",
			typeof issue.line === "number" ? `:${issue.line}` : "",
			typeof issue.column === "number" ? `:${issue.column}` : "",
		].join("");
		lines.push(
			`- **${issue.severity.toUpperCase()}** (${issue.source}) ${location} ${issue.message}`,
		);
	}
	if (issues.length > 60) {
		lines.push(`... and ${issues.length - 60} more.`);
	}
	return lines.join("\n");
}

// ─── Tool result helpers ─────────────────────────────────────────────────────

function getToolInputPath(
	input: unknown,
): string | undefined {
	if (isRecord(input)) {
		const raw = input.path;
		if (typeof raw === "string" && raw.length > 0) return raw;
	}
}

function getToolInputCommand(
	input: unknown,
): string | undefined {
	if (isRecord(input)) {
		const raw = input.command;
		if (typeof raw === "string" && raw.length > 0) return raw;
	}
}

function pathFromToolResult(
	event: ToolResultEvent,
	cwd: string,
): string | undefined {
	if (event.toolName === "write" || event.toolName === "edit") {
		const raw = getToolInputPath(event.input);
		if (raw) return normalizeToolPath(cwd, raw);
	}
}

// ─── Main extension ──────────────────────────────────────────────────────────

export default function qualityGate(pi: ExtensionAPI): void {
	let state: TurnState = {
		cwd: process.cwd(),
		toolPaths: new Set(),
		gitRoot: null,
		gitBaseline: new Set(),
		hadBash: false,
		warnings: [],
	};
	let config: QualityGateConfig = DEFAULT_CONFIG;

	pi.on("session_shutdown", () => {
		if (bridgeClient) {
			bridgeClient.disconnect();
			bridgeClient = null;
		}
	});

	pi.on("turn_start", async (_event, ctx) => {
		try {
			const { config: resolvedConfig, warnings: configWarnings } =
				resolveConfig(ctx.cwd);
			config = resolvedConfig;
			state = {
				cwd: ctx.cwd,
				toolPaths: new Set(),
				gitRoot: null,
				gitBaseline: new Set(),
				hadBash: false,
				warnings: [...configWarnings],
			};

			if (!config.enabled || !config.gitEnabled) return;

			const { root, error: gitRootError } = await getGitRoot(pi, ctx.cwd);
			if (gitRootError) {
				state.warnings.push(`Git integration: ${gitRootError}`);
			}
			state.gitRoot = root;

			if (state.gitRoot) {
				const { files, error: statusError } = await gitStatusFiles(
					pi,
					state.gitRoot,
				);
				if (statusError) {
					state.warnings.push(`Git baseline: ${statusError}`);
				}
				state.gitBaseline = files ?? new Set();
			}
		} catch (err) {
			if (!isStaleExtensionContext(err)) throw err;
		}
	});

	pi.on("tool_result", (event: ToolResultEvent) => {
		if (!config.enabled) return;
		if (event.toolName === "bash") {
			state.hadBash = true;
			const raw = getToolInputCommand(event.input);
			if (raw) {
				for (const filePath of inferBashModifiedPaths(raw, state.cwd)) {
					state.toolPaths.add(filePath);
				}
			}
			return;
		}
		const file = pathFromToolResult(event, state.cwd);
		if (file) state.toolPaths.add(file);
	});

	async function computeGitDelta(
		pi: ExtensionAPI,
		st: TurnState,
	): Promise<Set<string>> {
		const delta = new Set<string>();
		if (!st.gitRoot) return delta;
		const { files: currentFiles, error } = await gitStatusFiles(pi, st.gitRoot);
		if (error) {
			st.warnings.push(`Git delta: ${error}`);
			return delta;
		}
		if (!currentFiles) return delta;
		for (const file of diffSet(st.gitBaseline, currentFiles)) {
			delta.add(file);
		}
		// Include previously-dirty files when bash ran, since path inference may miss some
		if (st.hadBash) {
			for (const file of currentFiles) {
				if (st.gitBaseline.has(file)) delta.add(file);
			}
		}
		return delta;
	}

	function collectChangedFiles(
		st: TurnState,
		gitDelta: Set<string>,
		cwd: string,
		cfg: QualityGateConfig,
	): string[] {
		const rawFiles = dedupe([
			...st.toolPaths,
			...[...gitDelta].map((file) =>
				resolve(st.gitRoot ?? cwd, file),
			),
		]);
		return rawFiles
			.filter(
				(file) =>
					existsSync(file) && !shouldSkipFile(file, cwd, cfg),
			)
			.slice(0, cfg.fileLimit);
	}

	async function collectAllIssues(
		pi: ExtensionAPI,
		st: TurnState,
		changedFiles: string[],
		cfg: QualityGateConfig,
		cwd: string,
		signal: AbortSignal | undefined,
	): Promise<Issue[]> {
		const issues: Issue[] = [];
		for (const warning of st.warnings) {
			issues.push({ source: "quality-gate", severity: "info", message: warning, raw: warning });
		}
		const { client: bridge, reason } = await ensureBridgeConnected(cwd, cfg.vscode.connectTimeoutMs);
		if (bridge) {
			issues.push(...(await runVscodeQuality(bridge, changedFiles, cfg)));
		} else if (cfg.vscode.enabled) {
			issues.push({
				source: "vscode-bridge",
				severity: "warning",
				message: `VS Code bridge unavailable: ${reason}`,
				raw: String(reason),
			});
		}
		issues.push(
			...(await runShellChecks(pi, changedFiles, cfg, cwd, signal)),
			...(await runSonarQubeCheck(pi, changedFiles, cfg.sonarqube, cwd, signal)),
		);
		return issues;
	}

	pi.on("turn_end", async (_event, ctx) => {
		try {
			if (!config.enabled) return;
			if (state.toolPaths.size === 0 && !state.hadBash && !state.gitRoot) return;

			const gitDelta = await computeGitDelta(pi, state);
			const changedFiles = collectChangedFiles(state, gitDelta, ctx.cwd, config);
			if (changedFiles.length === 0) return;

			const issues = await collectAllIssues(pi, state, changedFiles, config, ctx.cwd, ctx.signal);
			if (issues.length === 0) return;
			if (issues.every((issue) => issue.severity === "info")) return;

			pi.sendMessage(
				{
					customType: "quality-gate",
					content: formatMessage(issues),
					display: true,
					details: { issues, files: changedFiles },
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		} catch (err) {
			if (!isStaleExtensionContext(err)) throw err;
		}
	});
}
