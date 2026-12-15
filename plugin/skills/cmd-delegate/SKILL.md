---
name: cmd-delegate
description: >-
  Delegate a coding, debugging, research, testing, code review, or architecture task
  to Command Code CLI (cmd) through the Command Code Bridge MCP server with workspace
  isolation and structured result tracking. Use when the user asks to delegate work to
  Command Code or offload implementation/exploration tasks.
---

# Delegate Task to Command Code

Follow this procedure when delegating work to Command Code (`cmd`):

## Steps

1. **Verify readiness (if not yet checked in this session)**:
   Call `bridge_doctor` with `workingDirectory` set to the target workspace root. If choosing a non-default model, call `bridge_list_models` to confirm the exact model ID.
2. **Choose role, scope, and execution mode**:
   - Write roles (`developer`, `debugger`, `tester`): run with `permissionMode: "isolated-write"` and `isolationMode: "auto"`.
   - Read-only roles (`researcher`, `reviewer`, `architect`): run with `permissionMode: "read-only"`.
   - Always pass `relevantFiles` for write tasks so file ownership tracking prevents concurrent conflicts.
   - Set `background: true` for long or parallel tasks; poll progress with `bridge_task_status(waitSeconds=15)`.
3. **Submit delegation**:
   Call `bridge_delegate` with clear requirements, `workingDirectory`, `relevantFiles`, `context`, `role`, and optional `model`, `effort`, `maxTurns`, `timeoutSeconds`.
4. **Never auto-accept**:
   Once `bridge_delegate` settles, proceed to the `/cmd-review` workflow: inspect `bridge_task_diff`, run independent checks with `bridge_verify`, land with `bridge_land`, and record acceptance with `bridge_accept`.
5. **Handle failures or interruptions**:
   - Use `bridge_retry` (within `maxRetries`) with `correctionPrompt` if the worker missed requirements or was interrupted.
   - Use `bridge_cancel` to stop a runaway background task cleanly.
