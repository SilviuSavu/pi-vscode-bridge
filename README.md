# Pi VS Code Bridge

Companion VS Code extension and quality gate for the Pi coding agent.

## Contents

- `vscode/pi-vscode-bridge/` — VS Code companion extension that exposes VS Code APIs to Pi via a JSONL bridge protocol
- `agent/extensions/quality-gate.ts` — Pi-side quality gate extension that runs post-turn checks (VS Code diagnostics, semgrep, antislop, trufflehog, trivy, SonarQube)

## Setup

1. Install the VS Code extension from `vscode/pi-vscode-bridge/`
2. Place `quality-gate.ts` in your Pi extensions directory
3. Configure `.pi/quality-gate.json` in your workspace as needed
