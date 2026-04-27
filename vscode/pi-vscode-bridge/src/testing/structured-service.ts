import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import * as vscode from "vscode";
import {
    FAMILY_SPECS,
    GENERIC_EXCLUDE,
    GENERIC_INCLUDE,
    detectTestingFamilies,
    familyLabel,
    familySpec,
    selectEffectiveFamily,
    shouldUseFamilyExcludes,
    shouldUseFamilyIncludes,
    type StructuredTestingConfiguredFamily,
    type StructuredTestingDetection,
    type StructuredTestingFamily,
} from "./frameworks";

const CONFIG_SECTION = "piVscodeBridge.testing.fileController";

export interface StructuredTestingExtensionRecommendation {
    id: string;
    family: StructuredTestingFamily;
    reason: string;
    installed: boolean;
}

export interface StructuredTestingItemSummary {
    id: string;
    label: string;
    description?: string;
    path?: string;
    relativePath?: string;
    busy: boolean;
    canResolveChildren: boolean;
}

export interface StructuredTestingState {
    enabled: boolean;
    controllerId: string;
    label: string;
    itemCount: number;
    configuredFamily: StructuredTestingConfiguredFamily;
    effectiveFamily: StructuredTestingFamily;
    detections: StructuredTestingDetection[];
    recommendedExtensions: StructuredTestingExtensionRecommendation[];
    include: string[];
    exclude: string[];
    runConfigured: boolean;
    runCommand?: string;
    runArgs: string[];
    cwdTemplate?: string;
    lastRefreshAt?: string;
}

export interface StructuredTestingRunResult {
    started: boolean;
    runId: string;
    requestedItemIds: string[];
    resolvedItemIds: string[];
    runConfigured: boolean;
}

interface StructuredTestingRawConfig {
    enabled: boolean;
    family: StructuredTestingConfiguredFamily;
    include: string[];
    exclude: string[];
    runCommand: string;
    runArgs: string[];
    cwd: string;
}

interface StructuredTestingEffectiveConfig extends StructuredTestingRawConfig {
    effectiveFamily: StructuredTestingFamily;
    detections: StructuredTestingDetection[];
    recommendedExtensions: StructuredTestingExtensionRecommendation[];
}

export class StructuredTestingService implements vscode.Disposable {
    private readonly controller: vscode.TestController;
    private readonly itemsById = new Map<string, vscode.TestItem>();
    private readonly disposables: vscode.Disposable[] = [];
    private publisher?: (event: string, params?: unknown) => void;
    private lastRefreshAt?: string;
    private cachedConfig: StructuredTestingEffectiveConfig = {
        enabled: true,
        family: "auto",
        effectiveFamily: "generic",
        detections: [],
        recommendedExtensions: [],
        include: [...GENERIC_INCLUDE],
        exclude: [...GENERIC_EXCLUDE],
        runCommand: "",
        runArgs: [],
        cwd: "${workspaceFolder}",
    };

    constructor() {
        this.controller = vscode.tests.createTestController("pi-structured-file-tests", "Pi Structured File Tests");
        this.controller.refreshHandler = async () => {
            await this.refresh();
        };
        this.controller.createRunProfile(
            "Run",
            vscode.TestRunProfileKind.Run,
            async (request, token) => {
                await this.executeRun(request, token);
            },
            true,
        );

        this.disposables.push(
            this.controller,
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (!event.affectsConfiguration(CONFIG_SECTION)) return;
                void this.refresh();
            }),
        );

        void this.refresh();
    }

    dispose(): void {
        for (const disposable of this.disposables.splice(0)) {
            disposable.dispose();
        }
    }

    setPublisher(publisher: (event: string, params?: unknown) => void): void {
        this.publisher = publisher;
    }

    getState(): StructuredTestingState {
        return {
            enabled: this.cachedConfig.enabled,
            controllerId: this.controller.id,
            label: this.controller.label,
            itemCount: this.itemsById.size,
            configuredFamily: this.cachedConfig.family,
            effectiveFamily: this.cachedConfig.effectiveFamily,
            detections: this.cachedConfig.detections.map((detection) => ({ ...detection, reasons: [...detection.reasons], recommendedExtensions: [...detection.recommendedExtensions] })),
            recommendedExtensions: this.cachedConfig.recommendedExtensions.map((recommendation) => ({ ...recommendation })),
            include: [...this.cachedConfig.include],
            exclude: [...this.cachedConfig.exclude],
            runConfigured: Boolean(this.cachedConfig.runCommand),
            runCommand: this.cachedConfig.runCommand || undefined,
            runArgs: [...this.cachedConfig.runArgs],
            cwdTemplate: this.cachedConfig.cwd || undefined,
            lastRefreshAt: this.lastRefreshAt,
        };
    }

    async detect(): Promise<StructuredTestingState> {
        this.cachedConfig = await this.resolveEffectiveConfig();
        this.updateControllerLabel(this.cachedConfig.effectiveFamily);
        return this.getState();
    }

    listItems(): { items: StructuredTestingItemSummary[] } {
        const items = [...this.itemsById.values()]
            .map((item) => this.serializeItem(item))
            .sort((a, b) => (a.relativePath ?? a.label).localeCompare(b.relativePath ?? b.label));
        return { items };
    }

    getRecommendedExtensions(family?: StructuredTestingConfiguredFamily): StructuredTestingExtensionRecommendation[] {
        if (family && family !== "auto") {
            return this.buildRecommendationsForFamilies([family]);
        }

        const families = new Set<StructuredTestingFamily>([this.cachedConfig.effectiveFamily]);
        for (const detection of this.cachedConfig.detections) families.add(detection.family);
        families.delete("generic");
        return this.buildRecommendationsForFamilies([...families]);
    }

    async setFamily(family: StructuredTestingConfiguredFamily): Promise<StructuredTestingState> {
        await vscode.workspace.getConfiguration(CONFIG_SECTION).update("family", family, vscode.ConfigurationTarget.Workspace);
        await this.refresh();
        return this.getState();
    }

    async refresh(): Promise<{ refreshed: true; state: StructuredTestingState }> {
        this.cachedConfig = await this.resolveEffectiveConfig();
        this.updateControllerLabel(this.cachedConfig.effectiveFamily);

        if (!this.cachedConfig.enabled) {
            this.itemsById.clear();
            this.controller.items.replace([]);
            this.lastRefreshAt = new Date().toISOString();
            const state = this.getState();
            this.publish("testing.structured.changed", { state, items: [] });
            return { refreshed: true, state };
        }

        const seen = new Map<string, vscode.TestItem>();
        for (const include of this.cachedConfig.include) {
            const uris = await vscode.workspace.findFiles(include, this.toExcludeGlob(this.cachedConfig.exclude));
            for (const uri of uris) {
                const id = uri.toString();
                if (seen.has(id)) continue;
                const existing = this.itemsById.get(id);
                const item = existing ?? this.controller.createTestItem(id, basename(uri.fsPath), uri);
                item.label = basename(uri.fsPath);
                item.description = vscode.workspace.asRelativePath(uri, false);
                seen.set(id, item);
            }
        }

        this.itemsById.clear();
        for (const [id, item] of seen) {
            this.itemsById.set(id, item);
        }
        this.controller.items.replace([...seen.values()]);
        this.lastRefreshAt = new Date().toISOString();
        const state = this.getState();
        this.publish("testing.structured.changed", { state, items: this.listItems().items });
        return { refreshed: true, state };
    }

    run(itemIds?: string[]): StructuredTestingRunResult {
        const requestedItemIds = itemIds && itemIds.length > 0 ? itemIds : undefined;
        const resolvedItems = this.resolveItems(requestedItemIds);
        if (requestedItemIds && resolvedItems.length === 0) {
            throw new Error("No structured test items matched the requested itemIds");
        }
        const runId = randomUUID();
        void this.executeRun(new vscode.TestRunRequest(requestedItemIds ? resolvedItems : undefined), undefined, runId);
        return {
            started: true,
            runId,
            requestedItemIds: requestedItemIds ?? [],
            resolvedItemIds: resolvedItems.map((item) => item.id),
            runConfigured: Boolean(this.cachedConfig.runCommand),
        };
    }

    private async executeRun(request: vscode.TestRunRequest, token?: vscode.CancellationToken, explicitRunId?: string): Promise<void> {
        const runId = explicitRunId ?? randomUUID();
        const run = this.controller.createTestRun(request, `Pi Structured Run ${new Date().toLocaleTimeString()}`);
        const effectiveToken = token ?? run.token;
        const items = this.resolveItems(request.include?.map((item) => item.id));
        const selectedItems = items.length > 0 ? items : [...this.itemsById.values()];
        const config = this.cachedConfig;

        for (const item of selectedItems) {
            run.enqueued(item);
        }

        this.publish("testing.structured.runStarted", {
            runId,
            itemIds: selectedItems.map((item) => item.id),
            state: this.getState(),
        });

        if (!config.runCommand) {
            for (const item of selectedItems) {
                run.errored(item, new vscode.TestMessage(`Set ${CONFIG_SECTION}.runCommand or choose a supported family wrapper to enable Pi structured test runs.`));
                this.publish("testing.structured.itemFinished", {
                    runId,
                    itemId: item.id,
                    outcome: "errored",
                    reason: "runCommand is not configured",
                });
            }
            run.end();
            this.publish("testing.structured.runFinished", {
                runId,
                finished: true,
                itemCount: selectedItems.length,
                runConfigured: false,
            });
            return;
        }

        let passed = 0;
        let failed = 0;
        let skipped = 0;
        let errored = 0;

        for (const item of selectedItems) {
            if (effectiveToken?.isCancellationRequested || run.token.isCancellationRequested) {
                run.skipped(item);
                skipped += 1;
                this.publish("testing.structured.itemFinished", {
                    runId,
                    itemId: item.id,
                    outcome: "skipped",
                    reason: "cancelled",
                });
                continue;
            }

            run.started(item);
            this.publish("testing.structured.itemStarted", { runId, itemId: item.id });
            const startedAt = Date.now();
            try {
                const result = await this.executeConfiguredCommand(item, config, run, effectiveToken ?? run.token);
                const durationMs = Date.now() - startedAt;
                if (result.exitCode === 0) {
                    run.passed(item, durationMs);
                    passed += 1;
                    this.publish("testing.structured.itemFinished", {
                        runId,
                        itemId: item.id,
                        outcome: "passed",
                        durationMs,
                    });
                } else {
                    run.failed(item, new vscode.TestMessage(`Command exited with code ${String(result.exitCode)}`), durationMs);
                    failed += 1;
                    this.publish("testing.structured.itemFinished", {
                        runId,
                        itemId: item.id,
                        outcome: "failed",
                        durationMs,
                        exitCode: result.exitCode,
                    });
                }
            } catch (error) {
                const durationMs = Date.now() - startedAt;
                run.errored(item, new vscode.TestMessage(error instanceof Error ? error.message : String(error)), durationMs);
                errored += 1;
                this.publish("testing.structured.itemFinished", {
                    runId,
                    itemId: item.id,
                    outcome: "errored",
                    durationMs,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }

        run.end();
        this.publish("testing.structured.runFinished", {
            runId,
            finished: true,
            itemCount: selectedItems.length,
            runConfigured: true,
            family: config.effectiveFamily,
            passed,
            failed,
            skipped,
            errored,
        });
    }

    private async resolveEffectiveConfig(): Promise<StructuredTestingEffectiveConfig> {
        const raw = this.readRawConfig();
        const detections = await detectTestingFamilies(raw.exclude);
        const effectiveFamily = selectEffectiveFamily(raw.family, detections);
        const defaults = familySpec(effectiveFamily);
        return {
            ...raw,
            effectiveFamily,
            detections,
            recommendedExtensions: this.buildRecommendations(raw.family, detections, effectiveFamily),
            include: shouldUseFamilyIncludes(raw.include) ? [...defaults.include] : [...raw.include],
            exclude: shouldUseFamilyExcludes(raw.exclude) ? [...defaults.exclude] : [...raw.exclude],
            runCommand: raw.runCommand || defaults.runCommand,
            runArgs: raw.runArgs.length > 0 ? [...raw.runArgs] : [...defaults.runArgs],
            cwd: raw.cwd || defaults.cwd,
        };
    }

    private async executeConfiguredCommand(
        item: vscode.TestItem,
        config: StructuredTestingEffectiveConfig,
        run: vscode.TestRun,
        token: vscode.CancellationToken,
    ): Promise<{ exitCode: number | null }> {
        const workspaceFolder = item.uri ? vscode.workspace.getWorkspaceFolder(item.uri)?.uri.fsPath : undefined;
        const values = {
            file: item.uri?.fsPath ?? "",
            relativeFile: item.uri ? vscode.workspace.asRelativePath(item.uri, false) : "",
            workspaceFolder: workspaceFolder ?? "",
        };
        const command = this.interpolate(config.runCommand, values);
        const args = config.runArgs.map((arg) => this.interpolate(arg, values));
        const cwd = this.interpolate(config.cwd || values.workspaceFolder || process.cwd(), values);

        return await new Promise<{ exitCode: number | null }>((resolve, reject) => {
            const child = spawn(command, args, {
                cwd,
                env: process.env,
                stdio: ["ignore", "pipe", "pipe"],
            });

            const disposeCancellation = token.onCancellationRequested(() => {
                child.kill();
            });

            child.stdout?.on("data", (chunk: Buffer | string) => {
                run.appendOutput(this.normalizeOutput(typeof chunk === "string" ? chunk : chunk.toString("utf8")), undefined, item);
            });
            child.stderr?.on("data", (chunk: Buffer | string) => {
                run.appendOutput(this.normalizeOutput(typeof chunk === "string" ? chunk : chunk.toString("utf8")), undefined, item);
            });
            child.on("error", (error) => {
                disposeCancellation.dispose();
                reject(error);
            });
            child.on("close", (exitCode) => {
                disposeCancellation.dispose();
                resolve({ exitCode });
            });
        });
    }

    private buildRecommendations(
        configuredFamily: StructuredTestingConfiguredFamily,
        detections = this.cachedConfig.detections,
        effectiveFamily = this.cachedConfig.effectiveFamily,
    ): StructuredTestingExtensionRecommendation[] {
        if (configuredFamily !== "auto") {
            return this.buildRecommendationsForFamilies([configuredFamily]);
        }
        const families = new Set<StructuredTestingFamily>();
        if (effectiveFamily !== "generic") families.add(effectiveFamily);
        for (const detection of detections) {
            if (detection.family !== "generic") families.add(detection.family);
        }
        return this.buildRecommendationsForFamilies([...families]);
    }

    private buildRecommendationsForFamilies(families: StructuredTestingFamily[]): StructuredTestingExtensionRecommendation[] {
        const recommendations = new Map<string, StructuredTestingExtensionRecommendation>();
        for (const family of families) {
            if (family === "generic") continue;
            const spec = FAMILY_SPECS[family];
            for (const id of spec.recommendedExtensions) {
                recommendations.set(id, {
                    id,
                    family,
                    reason: `${familyLabel(family)} workspace support`,
                    installed: Boolean(vscode.extensions.getExtension(id)),
                });
            }
        }
        return [...recommendations.values()].sort((a, b) => a.id.localeCompare(b.id));
    }

    private normalizeOutput(value: string): string {
        return value.replace(/\r?\n/g, "\r\n");
    }

    private resolveItems(itemIds?: readonly string[]): vscode.TestItem[] {
        if (!itemIds || itemIds.length === 0) {
            return [...this.itemsById.values()];
        }
        return itemIds.map((itemId) => this.itemsById.get(itemId)).filter((item): item is vscode.TestItem => Boolean(item));
    }

    private serializeItem(item: vscode.TestItem): StructuredTestingItemSummary {
        return {
            id: item.id,
            label: item.label,
            description: item.description,
            path: item.uri?.fsPath,
            relativePath: item.uri ? vscode.workspace.asRelativePath(item.uri, false) : undefined,
            busy: item.busy,
            canResolveChildren: item.canResolveChildren,
        };
    }

    private readRawConfig(): StructuredTestingRawConfig {
        const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
        return {
            enabled: config.get<boolean>("enabled", true),
            family: config.get<StructuredTestingConfiguredFamily>("family", "auto"),
            include: config.get<string[]>("include", GENERIC_INCLUDE),
            exclude: config.get<string[]>("exclude", GENERIC_EXCLUDE),
            runCommand: config.get<string>("runCommand", "").trim(),
            runArgs: config.get<string[]>("runArgs", []),
            cwd: config.get<string>("cwd", "${workspaceFolder}"),
        };
    }

    private updateControllerLabel(family: StructuredTestingFamily): void {
        this.controller.label = family === "generic" ? "Pi Structured File Tests" : `Pi ${familyLabel(family)} File Tests`;
    }

    private toExcludeGlob(exclude: string[]): string | undefined {
        if (exclude.length === 0) return undefined;
        if (exclude.length === 1) return exclude[0];
        return `{${exclude.join(",")}}`;
    }

    private interpolate(template: string, values: Record<string, string>): string {
        return template.replace(/\$\{(file|relativeFile|workspaceFolder)\}/g, (_match, key: keyof typeof values) => values[key] ?? "");
    }

    private publish(event: string, params?: unknown): void {
        this.publisher?.(event, params);
    }
}
