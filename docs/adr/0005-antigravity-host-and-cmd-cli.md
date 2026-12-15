# Support Google Antigravity (`agy`) alongside Claude Code and Codex, with Command Code CLI (`via: "cli"`) fallback

Cheap Agent supports Google Antigravity (`agy`) alongside Claude Code (`claude`) and Codex (`codex`) through a single `Host = "claude" | "codex" | "agy"` server mode (`cheapag agy`), Antigravity manifest files (`plugin/.antigravity-plugin/plugin.json`, `plugin/mcp_config.json`, `plugin/hooks.json`), camelCase protojson hook handling (`src/hook.ts`), and Antigravity staging (`writeAgyPlugin` / `installAgyPlugin` in `src/install.ts`). When no OpenCode login is saved and `commandcode_cli: true` is configured in the user config (or `CHEAPAG_CMD_CLI=1`), the `commandcode` provider can also run through an already-authenticated `cmd` CLI (`cmd -p --output-format json --no-auto-update --skip-onboarding`) via `src/cmd-cli.ts` (`via: "cli"`).

## Considered Options

- **Maintain a separate standalone Antigravity plugin repo.** Duplicates routing, plan batching, reproduction checking, worktree landing, and edit guards, making upstream PRs impossible.
- **Require OpenCode `auth.json` for `commandcode` on `agy`:** Excludes machines where the user already authenticated via `cmd login` without a separate Command Code Provider API key.
- **Add additive `agy` host + `via: "cli"` backend inside `cheap-ag`:** Keeps Claude Code, Codex, and all existing OpenCode `auth.json` routes untouched while letting Antigravity auto-discover `plugin/` and run `cmd` CLI out of the box.

## Consequences

- Antigravity runs plugin MCP servers and hooks with `process.cwd()` set to the plugin folder rather than the workspace; `SessionStart` (`hook context agy`) and server instructions tell Antigravity to pass `root` explicitly, and the launcher skips the cwd `git rev-parse` short-circuit when `PLUGIN_ROOT` is set.
- Antigravity `PostToolUse` does not receive tool output text on `stdin`; `server.ts` writes the latest `delegate`/`reply`/`jobs`/`land` result to `.cheapag/hook/agy-last.json` so `hook result` keeps takeover tracking working.
- Optional user-config-only flags (`auto_allow`, `auto_guard`) and `cheapag autopilot [on | off]` let hands-free sessions run without modifying defaults for Claude Code, Codex, or repository `cheapag.json` security boundaries.
