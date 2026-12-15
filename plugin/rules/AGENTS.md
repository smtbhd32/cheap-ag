# Command Code Bridge Rules

Antigravity remains the primary orchestrator and sole quality-control authority whenever delegating work to Command Code (`cmd`).

## Mandatory Orchestration Rules

1. **Verify CLI and models explicitly — never silent-fallback**:
   - Run `bridge_doctor` when first working in a workspace or if CLI status is unknown.
   - Use `bridge_list_models` to confirm an exact model ID before delegating. If a chosen model fails or is unavailable, report the exact failure; never silently substitute a different model or provider.
2. **Enforce isolation and file safety**:
   - Keep `isolationMode: "auto"` (Git worktree for Git repos with commits; snapshot copy for non-Git or Git-prohibited projects). Never initialize `.git` in non-Git projects.
   - Specify `relevantFiles` on write tasks so concurrent tasks detect overlapping file ownership.
   - Never use `permissionMode: "workspace-write"` or `isolationMode: "none"` for edits unless explicitly requested and approved.
   - Read-only tasks (`researcher`, `reviewer`, `architect`) default to `read-only` (without `--yolo`).
3. **Never let Command Code judge its own work**:
   - After `bridge_delegate` finishes, treat `workerReportedSuccess` only as a worker claim.
   - Always inspect changed files (`bridge_task_diff` and reading files in `isolatedPath`), audit scope compliance (`scopeViolations` / `protectedViolations`), and run independent tests (`bridge_verify` or direct verification).
   - Land changes only after review (`bridge_land(action="apply")`), which creates a backup automatically, then verify live state and call `bridge_accept`.
4. **Transparent reporting**:
   - Distinguish clearly between: (1) worker-reported success, (2) tests executed, (3) tests passed, (4) independent Antigravity verification, and (5) final acceptance.
5. **Honest agent mode reporting**:
   - Role workflows run as isolated Command Code sessions (`executionMode: "isolated-session"`), not direct native CLI subagent bypasses.
