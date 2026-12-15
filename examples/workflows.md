# Example Workflows

## 1. Basic Coding Delegation (Git or Non-Git Workspace)

1. Check readiness:
   - Tool: `bridge_doctor` with `{"workingDirectory": "/path/to/project"}`
2. Delegate implementation:
   - Tool: `bridge_delegate` with:
     ```json
     {
       "task": "Implement parseDuration(str) in src/duration.mjs supporting ms, s, m, h and add unit tests in test/duration.test.mjs.",
       "workingDirectory": "/path/to/project",
       "relevantFiles": ["src/duration.mjs", "test/duration.test.mjs"],
       "role": "developer",
       "model": "deepseek/deepseek-v4.1-flash"
     }
     ```
3. Inspect worker diff and scope:
   - Tool: `bridge_task_diff` with `{"workingDirectory": "/path/to/project", "taskId": "<taskId>"}`
4. Run independent tests in isolated workspace:
   - Tool: `bridge_verify` with `{"workingDirectory": "/path/to/project", "taskId": "<taskId>", "commands": ["node --test test/duration.test.mjs"], "target": "isolated"}`
5. Land changes (creates backup automatically):
   - Tool: `bridge_land` with `{"workingDirectory": "/path/to/project", "taskId": "<taskId>", "action": "apply"}`
6. Record Antigravity verification & acceptance:
   - Tool: `bridge_accept` with `{"workingDirectory": "/path/to/project", "taskId": "<taskId>", "verificationStatus": "verified", "verificationSummary": "Reviewed diff and verified all duration unit tests pass.", "acceptanceStatus": "accepted", "acceptanceReason": "Clean implementation within scope."}`

## 2. Background Parallel Tasks with Conflict Protection

- Launch Task A on `src/math.mjs` (`background: true`)
- Launch Task B on `src/strings.mjs` (`background: true`)
- Attempting a Task C on `src/math.mjs` while Task A is active/unlanded raises `FILE_OWNERSHIP_CONFLICT`.
- Poll Task A/B with `bridge_task_status` (`waitSeconds: 30`), then verify and land each independently.

## 3. Read-Only Research or Code Review

- Delegate with `"role": "reviewer"` or `"role": "researcher"` (`permissionMode` defaults to `"read-only"`, omitting `--yolo` so Command Code blocks edits and shell execution).
