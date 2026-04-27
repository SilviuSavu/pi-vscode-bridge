import * as vscode from "vscode";
import { DapBridgeService } from "./dap/bridge-service";
import { PiDapConfigProvider } from "./dap/config-provider";
import { PI_DAP_PROXY_TYPE } from "./dap/debug-types";
import { PiDapDescriptorFactory } from "./dap/descriptor-factory";
import { DapSessionRegistry } from "./dap/session-registry";
import { BridgeServer } from "./server";
import { StructuredTestingService } from "./testing/structured-service";

let bridgeServer: BridgeServer | null = null;
let dapRegistry: DapSessionRegistry | null = null;
let dapBridgeService: DapBridgeService | null = null;
let structuredTestingService: StructuredTestingService | null = null;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    dapRegistry = new DapSessionRegistry();
    dapBridgeService = new DapBridgeService(dapRegistry);
    structuredTestingService = new StructuredTestingService();
    bridgeServer = new BridgeServer(context, dapBridgeService, structuredTestingService);

    const configProvider = new PiDapConfigProvider();
    const descriptorFactory = new PiDapDescriptorFactory(dapRegistry);

    context.subscriptions.push(
        dapRegistry,
        dapBridgeService,
        structuredTestingService,
        vscode.debug.registerDebugConfigurationProvider(PI_DAP_PROXY_TYPE, configProvider),
        vscode.debug.registerDebugAdapterDescriptorFactory(PI_DAP_PROXY_TYPE, descriptorFactory),
        vscode.commands.registerCommand("piVscodeBridge.start", async () => {
            await bridgeServer?.start();
            vscode.window.showInformationMessage("Pi VS Code bridge started.");
        }),
        vscode.commands.registerCommand("piVscodeBridge.stop", async () => {
            await bridgeServer?.stop();
            vscode.window.showInformationMessage("Pi VS Code bridge stopped.");
        }),
        {
            dispose: () => {
                void bridgeServer?.stop();
            },
        },
    );

    await bridgeServer.start();
}

export async function deactivate(): Promise<void> {
    await bridgeServer?.stop();
    bridgeServer = null;
    dapBridgeService = null;
    dapRegistry = null;
    structuredTestingService = null;
}
