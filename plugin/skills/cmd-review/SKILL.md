---
name: cmd-review
description: >-
  Independently inspect, test, land, or reject a delegated Command Code task before
  accepting changes into the workspace. Use after any bridge_delegate task settles.
---

# Independent Review and Integration

Command Code must never be the sole judge of its own work. Complete all checks below before reporting success to the user:

## Checklist

1. **Retrieve worker output & diff**:
   - Call `bridge_task_result` to inspect `workerReportedSuccess`, `exitCode`, `blockedToolsCount`, and `workerSummary`.
   - Call `bridge_task_diff` to inspect `changedFiles`, `scopeViolations`, `protectedViolations`, and the unified `patch`.
2. **Review actual code**:
   - Read modified/added files inside `isolatedPath` (or review the full patch) for correctness, security, edge cases, and adherence to project instructions.
   - Confirm no unrelated files (`scopeViolations`) or protected files were modified unexpectedly.
3. **Run independent tests**:
   - Call `bridge_verify` with concrete test/lint/build commands against `target: "isolated"` (or run tests directly) and inspect actual stdout/stderr and exit codes.
   - If checks fail or code is flawed, call `bridge_retry` with `correctionPrompt` or `bridge_land(action="discard")`.
4. **Integrate safely**:
   - Call `bridge_land(action="apply")`. If a conflict is reported, live workspace files remain untouched; resolve or discard safely.
   - Note the returned `backupId` so `bridge_land(action="rollback", backupId=...)` can restore pre-land files if post-land checks fail.
   - Optionally re-run `bridge_verify(target="live", ...)` to confirm zero integration regressions.
5. **Record verdict and report clearly**:
   - Call `bridge_accept` with `verificationStatus: "verified"` and `acceptanceStatus: "accepted"` (or `"rejected"`).
   - Report all five distinctions explicitly: worker-reported success, tests executed, tests passed, independent Antigravity verification, and final acceptance.
