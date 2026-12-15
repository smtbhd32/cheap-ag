---
name: cmd-doctor
description: >-
  Verify Command Code CLI (cmd) installation, version, authentication status, model
  catalog access, and Git/snapshot isolation readiness for a workspace.
---

# Command Code Bridge Doctor

Use this skill to diagnose setup, CLI availability, authentication, or workspace isolation issues.

## Steps

1. Call `bridge_doctor` with `workingDirectory` set to the current project path (and optional `model` if validating a specific model).
2. Inspect the structured report:
   - `cliInstalled` / `cliVersion`: confirms `cmd` is reachable and reports its installed version.
   - `authenticated`: verifies `cmd status --json` without exposing credentials. If `false`, instruct the user to run `cmd login` or set `COMMAND_CODE_API_KEY`.
   - `recommendedIsolation`: shows `git-worktree` (when clean Git repo with commits exists and `allowGit !== false`) or `snapshot` (for non-Git or Git-prohibited projects).
   - `modelCheck`: confirms exact model availability when a model was specified.
3. If `bridge_doctor` cannot run over MCP, run the bundled diagnostic CLI directly from the plugin directory:
   `node scripts/bridge-cli.mjs doctor <workspaceDir>`
