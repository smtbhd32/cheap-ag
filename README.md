# Command Code Bridge (`command-code-bridge` v1.0.0)

> **Branch Role (`smtbhd32/cheap-ag`):**
> - **`command-code-bridge-v1` (this branch):** Frozen, self-contained standalone Google Antigravity plugin (`v1.0.0`) with Git worktree and **non-Git filesystem snapshot** isolation (`bridge_*` MCP server).
> - **`agy-antigravity-port`:** Active fork of `cheap-ag` (`v1.5.1`) extending Antigravity (`agy`) alongside Claude Code & Codex (`cheapag_*` tools, complexity routing, fallbacks, autopilot).
> - **`main`:** Unmodified upstream `muaaz9329/cheap-ag` baseline.
>
> Historical freeze details remain preserved in [FREEZE.md](./FREEZE.md), [HANDOFF.md](./HANDOFF.md), and [plugin/README.md](./plugin/README.md).

Reusable Google Antigravity plugin that lets Antigravity delegate coding, debugging, research, testing, code review, and architecture tasks to **Command Code CLI (`cmd`)** inside isolated Git worktrees or non-Git filesystem snapshots — while keeping Antigravity in control of verification, testing, and final acceptance.

---

## Included Components

- **MCP Server (`bridge`, `plugin/scripts/mcp-server.mjs`):** Zero external npm dependencies; exposes 12 tools (`bridge_doctor`, `bridge_list_models`, `bridge_delegate`, `bridge_task_status`, `bridge_task_result`, `bridge_task_diff`, `bridge_verify`, `bridge_land`, `bridge_accept`, `bridge_cancel`, `bridge_retry`, `bridge_cleanup`).
- **Skills:** `/cmd-doctor`, `/cmd-delegate`, `/cmd-review`.
- **Rules (`plugin/rules/AGENTS.md`):** Enforces isolation, strict no-silent-fallback model selection, and mandatory independent verification before acceptance.
- **Subagent (`plugin/agents/cmd-verifier.md`):** Read-only Antigravity verifier subagent (`cmd-verifier`) for independent code and test audits.
- **Hooks (`plugin/hooks.json`):** Session reminder, risky-mode confirmation gates, and secret redaction on tool outputs.
- **Diagnostic CLI (`plugin/scripts/bridge-cli.mjs`):** Standalone helper for `doctor`, `models`, `status`, and `cleanup`.

---

## Setup & Installation

### 1. Prerequisites

- [Google Antigravity](https://antigravity.google) (`agy >= 1.5.30`, App, or IDE)
- [Node.js](https://nodejs.org) `>= 20` (no `npm install` needed — zero external runtime dependencies)
- [Command Code CLI](https://commandcode.ai) (`cmd`) installed and authenticated (`cmd login` or `COMMAND_CODE_API_KEY`; verify with `cmd --no-auto-update status --json`)

### 2. Clone and Validate

```bash
git clone -b command-code-bridge-v1 https://github.com/smtbhd32/cheap-ag.git command-code-bridge
cd command-code-bridge
npm run validate    # runs: agy plugin validate --strict ./plugin
```

### 3. Run Offline / Full Tests

```bash
npm run test:unit   # runs offline unit + mock tests (no live cmd credits spent)
npm test            # runs unit + live cmd + packaging e2e suites (requires cmd + agy)
```

### 4. Install Into Antigravity

Install globally across Antigravity CLI, App, and IDE sessions:

```bash
agy plugin install ./plugin
agy plugin list --json
```

*(For workspace-only sharing instead of global installation, point `.agents/plugins.json` in your target workspace to the local `./plugin` path.)*

---

## How to Run & Use

### CLI Health Check & Utilities

```bash
node plugin/scripts/bridge-cli.mjs doctor [workspaceDir]
node plugin/scripts/bridge-cli.mjs models [query] [--refresh]
node plugin/scripts/bridge-cli.mjs status [workspaceDir] [taskId]
node plugin/scripts/bridge-cli.mjs cleanup [workspaceDir] [--days N]
```

### Antigravity Delegation Workflow

Inside any Antigravity session in your project workspace:

1. **Check readiness:** Invoke `/cmd-doctor` or `bridge_doctor` (`{"workingDirectory": "/path/to/project"}`).
2. **Delegate coding or read-only research:** Invoke `/cmd-delegate` or `bridge_delegate` with `task`, `workingDirectory`, `relevantFiles`, `role` (`developer`, `debugger`, `tester`, `researcher`, `reviewer`, `architect`), and an exact verified `model` (e.g., `deepseek/deepseek-v4.1-flash`).
   - Write roles run in an isolated Git worktree or non-Git snapshot copy (never writes directly to live files).
   - Read-only roles (`researcher`, `reviewer`, `architect`) omit `--yolo`.
3. **Inspect diff & test independently:** Run `bridge_task_diff`, `/cmd-review`, or `bridge_verify` (`target: "isolated"`) and optionally delegate review to the `cmd-verifier` subagent.
4. **Land & record acceptance:** Run `bridge_land` (`action: "apply"`, which creates an automatic rollback backup and checks file SHAs for conflicts), then record Antigravity verification and acceptance via `bridge_accept`.

See [examples/workflows.md](./examples/workflows.md) for full JSON payloads and parallel task examples.

### Optional Workspace Configuration

Copy a preset into your workspace root as `cmd-bridge.config.json` (or `.agents/cmd-bridge.config.json`):

- Git repositories: [examples/git-cmd-bridge.config.json](./examples/git-cmd-bridge.config.json)
- Non-Git folders (uses filesystem snapshots without running `git init`): [examples/non-git-cmd-bridge.config.json](./examples/non-git-cmd-bridge.config.json)
- Reference template: [plugin/skills/cmd-delegate/assets/cmd-bridge.config.example.json](./plugin/skills/cmd-delegate/assets/cmd-bridge.config.example.json)

---

## Disable or Uninstall

```bash
agy plugin disable command-code-bridge
agy plugin uninstall command-code-bridge
```

---

## Preserved Reference Documents

- [FREEZE.md](./FREEZE.md) — Why v1.0.0 was frozen and how active work transitioned to `agy-antigravity-port`
- [HANDOFF.md](./HANDOFF.md) — Detailed cross-session handoff notes, 12 MCP tool specs, and verified limitations
- [plugin/README.md](./plugin/README.md) — Original plugin bundle summary
- [LICENSE](./LICENSE) — MIT License
