# Pi VS Code Bridge

Companion VS Code extension for the Pi-side extension in `agent/extensions/pi-vscode/`.

## What it does

- starts a local JSONL bridge server
- writes `.pi/vscode-bridge.json` into each open workspace folder and adds it to `.pi/.gitignore`
- rotates the local bridge token each time the bridge server starts
- exposes public VS Code APIs to Pi for:
  - workspace state
  - unsaved text buffers
  - VS Code diff views for Pi-applied file changes
  - installed extension listing and extension installation
  - editor actions (open, close, save, undo, redo, set selection)
  - definitions, references, hover, document symbols
  - code actions, completion, rename
  - code lens and inlay hints
  - call hierarchy, type hierarchy, semantic tokens
  - document colors, color presentations, inline values
  - diagnostics
  - debug state and debug custom requests
  - tasks
  - command-based testing actions
  - a Pi-owned structured file-based test controller for discoverable test files
- contributes a Pi-owned `pi-dap-proxy` debugger type that runs a real inline DAP proxy for proxied sessions
- mirrors raw DAP traffic for subscribed Pi bridge clients via `dap.*` bridge methods/events

## Development

```bash
cd vscode/pi-vscode-bridge
npm install
npm run compile
```

Then open this folder in VS Code and press `F5` to launch an Extension Development Host.

## Commands

- `Pi: Start VS Code Bridge`
- `Pi: Stop VS Code Bridge`

## Pi-side usage

Once the companion extension is running in the same workspace:

1. ensure `agent/extensions/pi-vscode/` exists in your Pi config
2. in the Pi terminal session, run `/reload`
3. use `/vscode-bridge-status`
4. ask Pi to use `vscode_workspace_state`, `vscode_definition`, `vscode_diagnostics`, etc.

## Raw DAP bridge surface

For proxied `pi-dap-proxy` sessions, the bridge now supports:

- `dap.listSessions`
- `dap.getSession`
- `dap.request`
- `dap.startDebugging`
- `dap.stopDebugging`
- `dap.subscribe`
- `dap.unsubscribe`

and emits:

- `dap.sessionStarted`
- `dap.sessionTerminated`
- `dap.protocolMessage`

## `pi-dap-proxy` launch shape

```json
{
  "type": "pi-dap-proxy",
  "request": "launch",
  "name": "Pi DAP Proxy",
  "upstream": {
    "kind": "executable",
    "command": "node",
    "args": ["/absolute/path/to/adapter.js"]
  },
  "dap": {
    "program": "${file}",
    "cwd": "${workspaceFolder}"
  },
  "mirrorToPi": true
}
```

## Current scope

Implemented:

- bridge transport
- workspace-aware `read` / `write` / `edit`
- VS Code diff display for Pi-driven `write` / `edit` file updates and bridge-applied formatting/code actions
- installed extension listing and installation
- editor open / close / save / undo / redo / set selection
- diagnostics
- definition / references / hover / document symbols
- code actions / completion / rename
- code lens / inlay hints
- call hierarchy / type hierarchy / semantic tokens
- document colors / color presentations / inline values
- debug state + custom request
- tasks list/run
- command-based Testing view actions (support inspection, run/debug all, current file, at cursor, refresh, cancel, clear results, focus view)
- Pi-owned structured file-based test controller with bridge-backed state/list/refresh/run actions
- auto-detected family wrappers for `pytest`, `jest`, and `vitest`, plus recommended extension installation helpers
- generic Pi-owned full-DAP proxy wrapper for `pi-dap-proxy`
- raw DAP bridge session listing, subscription, request injection, and start/stop plumbing

## Structured testing controller configuration

The structured file-based controller discovers test files using workspace settings under:

- `piVscodeBridge.testing.fileController.enabled`
- `piVscodeBridge.testing.fileController.family`
- `piVscodeBridge.testing.fileController.include`
- `piVscodeBridge.testing.fileController.exclude`
- `piVscodeBridge.testing.fileController.runCommand`
- `piVscodeBridge.testing.fileController.runArgs`
- `piVscodeBridge.testing.fileController.cwd`

`runCommand`, `runArgs`, and `cwd` support these placeholders:

- `${file}`
- `${relativeFile}`
- `${workspaceFolder}`

When `family` is `auto`, Pi picks the strongest detected framework and applies built-in defaults for `pytest`, `jest`, or `vitest` if you have not overridden the command/include settings.

Recommended extension ids by family:

- `pytest` -> `ms-python.python`, `ms-python.debugpy`
- `jest` -> `Orta.vscode-jest`
- `vitest` -> `vitest.explorer`

Example:

```json
{
  "piVscodeBridge.testing.fileController.runCommand": "npm",
  "piVscodeBridge.testing.fileController.runArgs": ["test", "--", "${relativeFile}"],
  "piVscodeBridge.testing.fileController.cwd": "${workspaceFolder}"
}
```

Current structured testing actions now include framework detection, family selection, and recommended extension installation in addition to state/list/refresh/run.

Planned:

- higher-level Pi-side DAP tools layered on top of the raw channel
- family-specific wrappers like `pi-node`
- richer per-test-case structured testing wrappers layered on top of the current file-based `pytest`, `jest`, and `vitest` family defaults
- session replay/logging ergonomics and additional docs
