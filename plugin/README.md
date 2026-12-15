# Command Code Bridge

Reusable Google Antigravity plugin that lets Antigravity delegate coding, debugging, research, testing, code review, and architecture tasks to **Command Code CLI (`cmd`)** inside isolated Git worktrees or non-Git filesystem snapshots—while keeping Antigravity in control of verification, testing, and final acceptance.

## Included Components

- **MCP Server (`bridge`)**: Exposes 12 tools (`bridge_doctor`, `bridge_list_models`, `bridge_delegate`, `bridge_task_status`, `bridge_task_result`, `bridge_task_diff`, `bridge_verify`, `bridge_land`, `bridge_accept`, `bridge_cancel`, `bridge_retry`, `bridge_cleanup`).
- **Skills**: `/cmd-doctor`, `/cmd-delegate`, `/cmd-review`.
- **Rules (`rules/AGENTS.md`)**: Enforces isolation, strict no-silent-fallback model selection, and mandatory independent verification before acceptance.
- **Subagent (`agents/cmd-verifier.md`)**: Read-only Antigravity verifier subagent for independent code and test audits.
- **Hooks (`hooks.json`)**: Session reminder, risky-mode confirmation gates, and secret redaction on tool outputs.

## Prerequisites

- Google Antigravity (`agy >= 1.5.30` / App / IDE)
- Node.js `>= 20`
- Command Code CLI (`cmd`) installed and authenticated (`cmd login` or `COMMAND_CODE_API_KEY`)
