import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import * as vscode from "vscode";
import type { DapProtocolMirrorEvent } from "./types";

export class SessionLogWriter implements vscode.Disposable {
    private writeChain = Promise.resolve();

    constructor(private readonly filePath?: string) { }

    append(event: DapProtocolMirrorEvent): void {
        if (!this.filePath) return;
        const line = `${JSON.stringify(event)}\n`;
        this.writeChain = this.writeChain.then(async () => {
            await mkdir(dirname(this.filePath!), { recursive: true });
            await appendFile(this.filePath!, line, "utf8");
        }).catch(() => undefined);
    }

    dispose(): void {
        void this.writeChain;
    }
}
