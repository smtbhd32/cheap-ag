# Cross-Session Handoff: AGY Command Code Bridge

**Plugin Name:** `command-code-bridge` (Display Name: `Command Code Bridge`)  
**Version:** `1.0.0`  
**Project Root:** `/home/alita/Documents/agy-command-code-bridge`  
**Plugin Directory:** `/home/alita/Documents/agy-command-code-bridge/plugin`  
**Global Shared Install Location:** `/home/alita/.gemini/config/plugins/command-code-bridge`

---

## 1. Discovery & Cross-Session Sharing Status

The plugin has been validated with `agy plugin validate --strict` and installed globally via:

```bash
agy plugin install /home/alita/Documents/agy-command-code-bridge/plugin
```

Because Antigravity discovers global plugins from `~/.gemini/config/plugins/`, **`command-code-bridge` is automatically available to all other local Antigravity CLI, Antigravity App, and Antigravity IDE sessions** on this machine (open a new turn/session or run `/skills reload` + inspect `/plugin` or `agy plugin list --json`).

### Cross-Session Notification Note

Inspection of Antigravity `1.5.30` (`ConversationService` and `agy` CLI) confirmed that there is **no supported API or CLI mechanism** to push or inject a notification prompt into another independent active top-level CLI conversation (such as session `8e1a8795-792b-4b2c-8536-54fe55ce4c6c` observed via `ListConversations`). Therefore, no automated cross-session message was sent; this `HANDOFF.md` and the global plugin installation serve as the authoritative handoff mechanism.

---

## 2. Required Dependencies

- **Google Antigravity:** `agy >= 1.5.30` (App, CLI, or IDE)
- **Node.js:** `>= 20` (no external npm runtime dependencies required inside `plugin/`)
- **Command Code CLI (`cmd`):** Installed and authenticated (`cmd login` or `COMMAND_CODE_API_KEY`)
  - Verified on this machine: `cmd 1.96.1` at `/home/alita/.nvm/versions/node/v26.13.0/bin/cmd`

---

## 3. Installation Instructions (for Another Session or Fresh Machine)

If not already installed globally on the target machine:

```bash
agy plugin validate --strict /home/alita/Documents/agy-command-code-bridge/plugin
agy plugin install /home/alita/Documents/agy-command-code-bridge/plugin
agy plugin list --json
```

For workspace-only sharing instead of global installation, add `.agents/plugins.json` in the target repository pointing to `/home/alita/Documents/agy-command-code-bridge/plugin`.

---

## 4. Available Delegation Commands, Skills & Agents

### Bundled Skills (Slash Commands)
- `/cmd-doctor` — Verify `cmd` availability, version, authentication, isolation mode, and model validation.
- `/cmd-delegate` — Submit coding, debugging, research, testing, review, or architecture tasks to Command Code.
- `/cmd-review` — Inspect diffs, run independent tests, land changes with backup, or rollback/reject.

### Bundled MCP Server Tools (`bridge`)
- `bridge_doctor` — Check CLI, auth, Git/snapshot readiness, and optional model check.
- `bridge_list_models` — Query live models from `cmd --list-models`.
- `bridge_delegate` — Submit foreground or `background: true` task in an isolated workspace.
- `bridge_task_status` — Inspect task status/logs or wait (`waitSeconds`) for a background task.
- `bridge_task_result` — Retrieve full structured outcome + 5-field verification breakdown.
- `bridge_task_diff` — View changed files, scope/protected violations, and unified diff.
- `bridge_verify` — Run independent test/lint commands in `isolated` or `live` workspace.
- `bridge_land` — `apply` (conflict-checked with automatic backup), `discard`, or `rollback`.
- `bridge_accept` — Record Antigravity's `independentVerification` and `finalAcceptance` verdicts.
- `bridge_cancel` — Terminate a running/background task cleanly.
- `bridge_retry` — Retry a settled failed/timed-out/cancelled task within `maxRetries` (`--resume` supported).
- `bridge_cleanup` — Clean expired workspaces and task artifacts.

### Bundled Antigravity Subagent
- `cmd-verifier` (`agents/cmd-verifier.md`) — Read-only verifier subagent (`subagent: true`, `mainAgent: false`).

---

## 5. Supported Models and Role Modes

- **Models:** Dynamically discovered from `cmd --no-auto-update --list-models` (182+ models + `typesafe/jev` at inspection time). Verified with `deepseek/deepseek-v4.1-flash`. Unavailable models fail strictly (`MODEL_UNAVAILABLE`) with zero silent fallback.
- **Roles (`executionMode: "isolated-session"`):**
  - Read-only (no `--yolo`): `researcher`, `reviewer`, `architect` (`--plan`).
  - Isolated write (`--yolo` inside isolated copy only): `developer`, `debugger`, `tester`.

---

## 6. Verified Capabilities & Known Limitations

- **Verified:** Live `cmd 1.96.1` delegation in both non-Git snapshot and Git worktree workspaces, read-only permission blocking, background execution/polling, cancellation, retry limits, dead-PID crash recovery, concurrent file-ownership blocking, pre-land SHA conflict detection, backup/rollback, independent test gating, and fresh-workspace `agy 1.5.30` discovery & MCP execution (`10/10` test suites passing).
- **Known Limitations:**
  - `cmd` does not expose a CLI flag to bypass its top-level agent and run internal subagents directly; roles run as isolated sessions (`executionMode: "isolated-session"`).
  - `cmd -p` withholds `ask_user_question`; follow-up turns use `bridge_retry` with `--resume`.
  - Direct cross-session push messaging between unrelated active Antigravity CLI conversations is unsupported in `agy 1.5.30`.

---

## 7. Documentation Links

- [Overview & Quick Start](docs/README.md)
- [Architecture](docs/architecture.md)
- [Installation](docs/installation.md)
- [Configuration](docs/configuration.md)
- [Usage Guide](docs/usage.md)
- [Compatibility](docs/compatibility.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Testing Report](docs/testing.md)
- [Decision Log](docs/decision.md)
- [Changelog](docs/changelog.md)
