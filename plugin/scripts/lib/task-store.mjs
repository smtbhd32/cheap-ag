import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  buildDelegationPrompt,
  getCmdAuthStatus,
  resolveCmdBinary,
  resolveRoleProfile,
  runCommandCode,
  verifyModelAvailability,
} from "./cmd-adapter.mjs";
import {
  isPidAlive,
  killProcessGroup,
  loadWorkspaceConfig,
  projectDataDir,
  readJsonSafe,
  redact,
  resolveDataDir,
  writeJsonAtomic,
  writeTextAtomic,
} from "./common.mjs";
import {
  acquireFileOwnership,
  applyIsolatedChanges,
  cleanupIsolation,
  computeIsolationDiff,
  createIsolatedWorkspace,
  releaseFileOwnership,
  rollbackBackup,
  selectIsolationMode,
  snapshotLiveBaselines,
  updateFileOwnershipState,
} from "./isolation.mjs";

export const TASK_STATUSES = [
  "PENDING",
  "RUNNING",
  "WAITING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT",
];

const SETTLED_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELLED", "TIMED_OUT"]);

export class TaskManager {
  constructor({ dataDir } = {}) {
    this.dataDir = resolveDataDir(dataDir);
    this.activeRuns = new Map(); // taskId -> { promise, abortController, workspaceRoot }
    this.recoveredRoots = new Set();
  }

  taskDir(workspaceRoot, taskId) {
    return join(projectDataDir(workspaceRoot, this.dataDir), "tasks", taskId);
  }

  taskFile(workspaceRoot, taskId) {
    return join(this.taskDir(workspaceRoot, taskId), "task.json");
  }

  readTask(workspaceRoot, taskId) {
    const task = readJsonSafe(this.taskFile(workspaceRoot, taskId));
    if (!task) throw new Error(`Task "${taskId}" not found for workspace ${resolve(workspaceRoot)}`);
    return task;
  }

  saveTask(workspaceRoot, task) {
    task.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.taskFile(workspaceRoot, task.taskId), task);
    return task;
  }

  listTasks(workspaceRoot) {
    this.ensureRecovered(workspaceRoot);
    const tasksRoot = join(projectDataDir(workspaceRoot, this.dataDir), "tasks");
    if (!existsSync(tasksRoot)) return [];
    const items = [];
    for (const dir of readdirSync(tasksRoot)) {
      const t = readJsonSafe(join(tasksRoot, dir, "task.json"));
      if (t) items.push(t);
    }
    items.sort((a, b) => String(b.startedAt || "").localeCompare(String(a.startedAt || "")));
    return items;
  }

  ensureRecovered(workspaceRoot) {
    const root = resolve(workspaceRoot);
    if (this.recoveredRoots.has(root)) return [];
    this.recoveredRoots.add(root);
    const tasksRoot = join(projectDataDir(root, this.dataDir), "tasks");
    if (!existsSync(tasksRoot)) return [];
    const recovered = [];
    for (const dir of readdirSync(tasksRoot)) {
      const file = join(tasksRoot, dir, "task.json");
      const task = readJsonSafe(file);
      if (!task) continue;
      if (!SETTLED_STATUSES.has(task.status) && !this.activeRuns.has(task.taskId)) {
        const alive = task.pid ? isPidAlive(task.pid) : false;
        if (!alive) {
          task.status = "FAILED";
          task.errorCategory = "INTERRUPTED_PROCESS";
          task.errorMessage = "Worker process is no longer alive (recovered after bridge restart or interruption).";
          task.recoverable = Boolean(task.sessionId || task.isolationState);
          task.finishedAt = new Date().toISOString();
          writeJsonAtomic(file, task);
          recovered.push(task.taskId);
        }
      }
    }
    return recovered;
  }

  async submitTask(params) {
    const {
      task: description,
      workingDirectory,
      relevantFiles = [],
      context = "",
      role = "developer",
      model = null,
      effort = null,
      permissionMode = null, // "read-only" | "isolated-write" | "workspace-write"
      isolationMode = null,
      approvedUnisolatedWrites = false,
      allowConcurrentOverlap = false,
      maxTurns = null,
      timeoutSeconds = null,
      maxRetries = null,
      background = false,
      onProgress = null,
    } = params;

    if (!description || !String(description).trim()) {
      throw new Error("Task description is required");
    }
    if (!workingDirectory) {
      throw new Error("workingDirectory is required");
    }
    const workspaceRoot = resolve(workingDirectory);
    if (!existsSync(workspaceRoot)) {
      throw new Error(`Working directory does not exist: ${workspaceRoot}`);
    }

    this.ensureRecovered(workspaceRoot);
    const config = loadWorkspaceConfig(workspaceRoot);
    const roleProfile = resolveRoleProfile(role);

    // Check binary + auth
    const binRes = await resolveCmdBinary();
    if (!binRes.found) {
      throw Object.assign(new Error(binRes.error), { code: "CLI_NOT_FOUND" });
    }
    const auth = await getCmdAuthStatus(binRes.path);
    if (!auth.authenticated) {
      throw Object.assign(new Error(auth.error || "Command Code is not authenticated"), { code: "AUTH_ERROR" });
    }

    // Strict model check (no silent fallback)
    const requestedModel = model || config.defaultModel || null;
    const modelCheck = await verifyModelAvailability(binRes.path, this.dataDir, requestedModel, {
      ttlMs: config.modelCacheTtlMs,
    });
    if (!modelCheck.ok) {
      throw Object.assign(new Error(modelCheck.message), { code: modelCheck.errorCode, suggestions: modelCheck.suggestions });
    }
    const resolvedModel = modelCheck.resolvedModel;

    // Permission & isolation checks
    const requestedPerm = permissionMode || (roleProfile.readOnly ? "read-only" : "isolated-write");
    if (!["read-only", "isolated-write", "workspace-write"].includes(requestedPerm)) {
      throw new Error(`Invalid permissionMode "${requestedPerm}". Use read-only, isolated-write, or workspace-write.`);
    }
    const isReadOnly = requestedPerm === "read-only";
    const { mode: effectiveIsoMode, gitInfo } = selectIsolationMode(workspaceRoot, isolationMode || config.isolationMode, config);

    if (!isReadOnly && effectiveIsoMode === "none") {
      if (!(config.allowUnisolatedWrites && approvedUnisolatedWrites)) {
        throw Object.assign(
          new Error("Unisolated write execution refused: enable isolation (auto/git-worktree/snapshot) or explicitly set allowUnisolatedWrites in config and approvedUnisolatedWrites: true."),
          { code: "PERMISSION_DENIED" }
        );
      }
    }

    // Concurrency limit check
    const existingTasks = this.listTasks(workspaceRoot);
    const liveCount = existingTasks.filter((t) => t.status === "RUNNING" || t.status === "WAITING").length;
    if (liveCount >= (config.maxConcurrentTasks || 3)) {
      throw Object.assign(
        new Error(`Concurrency limit reached (${liveCount}/${config.maxConcurrentTasks} active tasks). Wait or cancel an active task first.`),
        { code: "CONCURRENCY_LIMIT" }
      );
    }

    const taskId = `t_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;

    // Ownership tracking for write tasks
    if (!isReadOnly) {
      const own = await acquireFileOwnership(workspaceRoot, this.dataDir, taskId, relevantFiles, allowConcurrentOverlap);
      if (!own.ok) {
        throw Object.assign(
          new Error(`File ownership conflict with active task(s): ${own.conflicts.map((c) => `${c.taskId} (${c.files.join(", ")})`).join("; ")}`),
          { code: "FILE_OWNERSHIP_CONFLICT", conflicts: own.conflicts }
        );
      }
    }

    let isolationState;
    let liveBaselineHashes = {};
    try {
      isolationState = createIsolatedWorkspace({
        taskId,
        workspaceRoot,
        dataDir: this.dataDir,
        mode: effectiveIsoMode,
        gitInfo,
        config,
      });
      liveBaselineHashes = snapshotLiveBaselines(workspaceRoot, isolationState, config);
    } catch (err) {
      if (!isReadOnly) await releaseFileOwnership(workspaceRoot, this.dataDir, taskId);
      throw err;
    }

    const effectiveEffort = effort || config.defaultEffort || null;
    const effectiveMaxTurns = maxTurns || roleProfile.defaultMaxTurns || config.defaultMaxTurns || 30;
    const effectiveTimeout = timeoutSeconds || config.defaultTimeoutSeconds || 300;
    const effectiveMaxRetries = maxRetries ?? config.defaultMaxRetries ?? 2;

    const task = {
      taskId,
      description: String(description).trim(),
      workingDirectory: workspaceRoot,
      relevantFiles: Array.isArray(relevantFiles) ? relevantFiles : [],
      context: String(context || ""),
      role: roleProfile.id,
      executionMode: roleProfile.executionMode,
      model: resolvedModel || auth.defaultModel || "default",
      requestedModel: requestedModel || null,
      effort: effectiveEffort,
      permissionMode: requestedPerm,
      readOnly: isReadOnly,
      isolationMode: effectiveIsoMode,
      isolatedPath: isolationState.isolatedPath,
      isolationState,
      liveBaselineHashes,
      status: "PENDING",
      pid: null,
      sessionId: null,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      finishedAt: null,
      durationMs: null,
      attempt: 1,
      maxRetries: effectiveMaxRetries,
      retryHistory: [],
      exitCode: null,
      errorCategory: null,
      errorMessage: null,
      turnCount: 0,
      usage: null,
      workerReportedSuccess: null,
      workerSummary: "",
      toolCalls: [],
      blockedTools: [],
      changedFiles: [],
      scopeViolations: [],
      protectedViolations: [],
      testsExecuted: [],
      testsPassed: null,
      testRuns: [],
      independentVerification: {
        status: "pending",
        verifiedBy: null,
        summary: "",
        checkedAt: null,
      },
      finalAcceptance: {
        status: "pending",
        reason: "",
        decidedAt: null,
      },
      landed: false,
      discarded: false,
      backupId: null,
      logs: {
        eventsFile: join(this.taskDir(workspaceRoot, taskId), "events.jsonl"),
        progressFile: join(this.taskDir(workspaceRoot, taskId), "progress.txt"),
        diffFile: join(this.taskDir(workspaceRoot, taskId), "diff.patch"),
        verifyLogFile: join(this.taskDir(workspaceRoot, taskId), "verify.log"),
      },
    };

    this.saveTask(workspaceRoot, task);

    const prompt = buildDelegationPrompt({
      task: task.description,
      roleProfile,
      workingDirectory: workspaceRoot,
      isolatedPath: isolationState.isolatedPath,
      relevantFiles: task.relevantFiles,
      context: task.context,
      allowWrites: !isReadOnly,
    });

    const runPromise = this._executeAttempt({
      bin: binRes.path,
      workspaceRoot,
      taskId,
      prompt,
      model: resolvedModel,
      effort: effectiveEffort,
      maxTurns: effectiveMaxTurns,
      readOnly: isReadOnly,
      planMode: roleProfile.planMode,
      timeoutSeconds: effectiveTimeout,
      resumeSessionId: null,
      config,
      onProgress,
    });

    if (background) {
      // Wait briefly (50ms) so PID & RUNNING state are flushed before returning handle
      await new Promise((r) => setTimeout(r, 50));
      return this.readTask(workspaceRoot, taskId);
    }

    return await runPromise;
  }

  async _executeAttempt({
    bin,
    workspaceRoot,
    taskId,
    prompt,
    model,
    effort,
    maxTurns,
    readOnly,
    planMode,
    timeoutSeconds,
    resumeSessionId,
    config,
    onProgress,
  }) {
    const abortController = new AbortController();
    const task = this.readTask(workspaceRoot, taskId);
    task.status = "RUNNING";
    task.errorCategory = null;
    task.errorMessage = null;
    this.saveTask(workspaceRoot, task);

    const eventsFile = task.logs.eventsFile;
    const progressFile = task.logs.progressFile;
    writeTextAtomic(progressFile, `[${new Date().toISOString()}] Attempt ${task.attempt} started (role=${task.role}, model=${task.model}, mode=${task.isolationMode})\n`);

    const execPromise = (async () => {
      try {
        const result = await runCommandCode({
          bin,
          cwd: task.isolatedPath,
          prompt,
          model,
          effort,
          maxTurns,
          readOnly,
          planMode,
          resumeSessionId,
          timeoutSeconds,
          abortSignal: abortController.signal,
          onStart: (pid) => {
            const cur = this.readTask(workspaceRoot, taskId);
            cur.pid = pid;
            this.saveTask(workspaceRoot, cur);
          },
          onEvent: (ev) => {
            try {
              appendFileSync(eventsFile, JSON.stringify(ev) + "\n");
              if (ev.kind === "event") {
                const e = ev.event;
                let line = null;
                if (e.type === "turn_start") line = `Turn ${e.turnNumber} started`;
                else if (e.type === "tool_queued") line = `Tool queued: ${e.toolName}`;
                else if (e.type === "tool_hook_blocked") line = `Tool blocked: ${e.toolName}`;
                else if (e.type === "run_end") line = `Run ended (${e.result?.stopReason || "done"})`;
                if (line) {
                  appendFileSync(progressFile, `[${new Date().toISOString()}] ${line}\n`);
                  onProgress?.(ev.lastTurn || 0, line);
                }
              }
            } catch {
              // logging errors must not abort task execution
            }
          },
        });

        const updated = this.readTask(workspaceRoot, taskId);
        updated.pid = null;
        updated.sessionId = result.sessionId || updated.sessionId;
        updated.exitCode = result.exitCode;
        updated.turnCount = result.turnCount || 0;
        updated.durationMs = result.durationMs;
        updated.usage = result.usage;
        updated.workerReportedSuccess = result.ok;
        updated.workerSummary = result.finalText || "";
        updated.toolCalls = (result.toolCalls || []).map((tc) => ({
          toolName: tc.toolName,
          toolCallId: tc.toolCallId,
        }));
        updated.blockedTools = result.blockedTools || [];
        updated.finishedAt = new Date().toISOString();

        if (result.cancelled) {
          updated.status = "CANCELLED";
          updated.errorCategory = "CANCELLED";
          updated.errorMessage = result.categoryMessage;
        } else if (result.timedOut) {
          updated.status = "TIMED_OUT";
          updated.errorCategory = "TIMED_OUT";
          updated.errorMessage = result.categoryMessage;
        } else if (result.ok) {
          updated.status = "COMPLETED";
        } else {
          updated.status = "FAILED";
          updated.errorCategory = result.category;
          updated.errorMessage = result.error || result.categoryMessage;
        }

        // Compute changed files & diff inside isolated workspace
        try {
          const diffInfo = computeIsolationDiff({
            isolationState: updated.isolationState,
            scopeFiles: updated.relevantFiles,
            config,
          });
          updated.changedFiles = diffInfo.changedFiles;
          updated.scopeViolations = diffInfo.scopeViolations;
          updated.protectedViolations = diffInfo.protectedViolations;
          if (diffInfo.patch) {
            writeTextAtomic(updated.logs.diffFile, diffInfo.patch);
          }
          // If read-only task produced zero changes, clean temporary snapshot/worktree automatically
          if (updated.readOnly && updated.changedFiles.length === 0 && updated.isolationMode !== "none") {
            cleanupIsolation(updated.isolationState);
            updated.discarded = true;
          }
        } catch (diffErr) {
          updated.diffError = diffErr.message;
        }

        if (!updated.readOnly) {
          if (updated.changedFiles.length === 0 && SETTLED_STATUSES.has(updated.status)) {
            await releaseFileOwnership(workspaceRoot, this.dataDir, taskId);
          } else {
            await updateFileOwnershipState(workspaceRoot, this.dataDir, taskId, {
              state: updated.status === "COMPLETED" ? "awaiting-review" : updated.status.toLowerCase(),
              files: updated.changedFiles.map((c) => c.path),
            });
          }
        }

        this.saveTask(workspaceRoot, updated);
        return updated;
      } finally {
        this.activeRuns.delete(taskId);
      }
    })();

    this.activeRuns.set(taskId, {
      promise: execPromise,
      abortController,
      workspaceRoot,
    });
    return execPromise;
  }

  async getTaskStatus({ workingDirectory, taskId = null, waitSeconds = 0 }) {
    const workspaceRoot = resolve(workingDirectory);
    this.ensureRecovered(workspaceRoot);
    if (!taskId) {
      return { tasks: this.listTasks(workspaceRoot) };
    }
    const active = this.activeRuns.get(taskId);
    if (active && waitSeconds > 0) {
      let waitTimer;
      try {
        await Promise.race([
          active.promise,
          new Promise((r) => {
            waitTimer = setTimeout(r, Math.min(waitSeconds, 300) * 1000);
            waitTimer.unref?.();
          }),
        ]);
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
      }
    }
    const task = this.readTask(workspaceRoot, taskId);
    const progress = existsSync(task.logs.progressFile)
      ? readFileSync(task.logs.progressFile, "utf8").split(/\r?\n/).filter(Boolean).slice(-15)
      : [];
    return { task, recentProgress: progress };
  }

  getTaskDiff({ workingDirectory, taskId }) {
    const workspaceRoot = resolve(workingDirectory);
    const task = this.readTask(workspaceRoot, taskId);
    const config = loadWorkspaceConfig(workspaceRoot);
    let patch = existsSync(task.logs.diffFile) ? readFileSync(task.logs.diffFile, "utf8") : "";
    let changedFiles = task.changedFiles || [];
    let scopeViolations = task.scopeViolations || [];
    let protectedViolations = task.protectedViolations || [];

    if (!task.discarded && !task.landed && task.isolationMode !== "none") {
      try {
        const fresh = computeIsolationDiff({
          isolationState: task.isolationState,
          scopeFiles: task.relevantFiles,
          config,
        });
        changedFiles = fresh.changedFiles;
        scopeViolations = fresh.scopeViolations;
        protectedViolations = fresh.protectedViolations;
        patch = fresh.patch;
        task.changedFiles = changedFiles;
        task.scopeViolations = scopeViolations;
        task.protectedViolations = protectedViolations;
        if (patch) writeTextAtomic(task.logs.diffFile, patch);
        this.saveTask(workspaceRoot, task);
      } catch {
        // use cached diff
      }
    }

    return {
      taskId: task.taskId,
      status: task.status,
      isolationMode: task.isolationMode,
      isolatedPath: task.isolatedPath,
      changedFiles,
      scopeViolations,
      protectedViolations,
      patch: redact(patch),
    };
  }

  async runIndependentChecks({ workingDirectory, taskId, commands = [], target = "isolated", timeoutSeconds = 120 }) {
    const workspaceRoot = resolve(workingDirectory);
    const task = this.readTask(workspaceRoot, taskId);
    if (task.status === "RUNNING" || task.status === "PENDING") {
      throw new Error(`Cannot run verification while task ${taskId} is ${task.status}`);
    }
    if (!Array.isArray(commands) || commands.length === 0) {
      throw new Error("At least one verification command must be provided in `commands`");
    }

    const cwd = target === "live" ? workspaceRoot : task.isolatedPath;
    if (!existsSync(cwd)) {
      throw new Error(`Target verification directory does not exist: ${cwd}`);
    }

    const runs = [];
    let allPassed = true;
    for (const command of commands) {
      const run = await this._runShellCheck(cwd, String(command), timeoutSeconds);
      runs.push(run);
      appendFileSync(
        task.logs.verifyLogFile,
        `\n=== [${new Date().toISOString()}] (${target}) $ ${command} ===\nexit=${run.exitCode} ok=${run.ok} durationMs=${run.durationMs}\n${run.output}\n`
      );
      if (!run.ok) {
        allPassed = false;
        break;
      }
    }

    task.testsExecuted = [...new Set([...(task.testsExecuted || []), ...runs.map((r) => r.command)])];
    task.testsPassed = allPassed;
    task.testRuns = [...(task.testRuns || []), ...runs];
    this.saveTask(workspaceRoot, task);

    return {
      taskId,
      target,
      cwd,
      testsExecuted: task.testsExecuted,
      testsPassed: task.testsPassed,
      runs,
      verifyLogFile: task.logs.verifyLogFile,
    };
  }

  _runShellCheck(cwd, command, timeoutSeconds = 120) {
    return new Promise((resolveRun) => {
      const started = Date.now();
      const child = spawn(command, {
        shell: true,
        cwd,
        detached: true,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
      });
      let output = "";
      let timedOut = false;
      const collect = (chunk) => {
        output = (output + redact(chunk)).slice(-512 * 1024);
      };
      child.stdout.setEncoding("utf8").on("data", collect);
      child.stderr.setEncoding("utf8").on("data", collect);

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child.pid, "SIGTERM");
        setTimeout(() => killProcessGroup(child.pid, "SIGKILL"), 2000).unref?.();
      }, timeoutSeconds * 1000);
      timer.unref?.();

      child.on("close", (code, signal) => {
        clearTimeout(timer);
        killProcessGroup(child.pid, "SIGKILL");
        resolveRun({
          command,
          ok: !timedOut && code === 0,
          exitCode: code,
          signal: signal || null,
          timedOut,
          durationMs: Date.now() - started,
          output: output.trim(),
        });
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolveRun({
          command,
          ok: false,
          exitCode: null,
          signal: null,
          timedOut: false,
          durationMs: Date.now() - started,
          output: err.message,
        });
      });
    });
  }

  async landTask({ workingDirectory, taskId, action = "apply", backupId = null, allowProtectedOverride = false }) {
    const workspaceRoot = resolve(workingDirectory);
    if (action === "rollback") {
      if (!backupId) throw new Error("backupId is required for rollback");
      const rb = await rollbackBackup({ workspaceRoot, dataDir: this.dataDir, backupId });
      if (taskId) {
        try {
          const task = this.readTask(workspaceRoot, taskId);
          task.landed = false;
          task.finalAcceptance = {
            status: "rejected",
            reason: `Rolled back backup ${backupId}`,
            decidedAt: new Date().toISOString(),
          };
          this.saveTask(workspaceRoot, task);
        } catch {
          // optional task update
        }
      }
      return rb;
    }

    const task = this.readTask(workspaceRoot, taskId);
    if (task.status === "RUNNING" || task.status === "PENDING") {
      throw new Error(`Cannot ${action} task ${taskId} while status is ${task.status}`);
    }

    if (action === "discard") {
      if (task.landed) {
        throw new Error(`Task ${taskId} was already landed (use rollback with backupId=${task.backupId} to revert live changes).`);
      }
      cleanupIsolation(task.isolationState);
      await releaseFileOwnership(workspaceRoot, this.dataDir, taskId);
      task.discarded = true;
      this.saveTask(workspaceRoot, task);
      return { ok: true, taskId, action: "discard", message: "Isolated workspace discarded and ownership released." };
    }

    if (action === "apply") {
      if (task.discarded) {
        throw new Error(`Cannot apply task ${taskId}: its isolated workspace was already discarded.`);
      }
      if (task.landed) {
        return { ok: true, taskId, action: "apply", alreadyLanded: true, backupId: task.backupId };
      }
      if (task.finalAcceptance?.status === "rejected") {
        throw new Error(`Cannot apply task ${taskId}: finalAcceptance is marked 'rejected'.`);
      }

      const config = loadWorkspaceConfig(workspaceRoot);
      const diff = computeIsolationDiff({
        isolationState: task.isolationState,
        scopeFiles: task.relevantFiles,
        config,
      });
      task.changedFiles = diff.changedFiles;
      task.scopeViolations = diff.scopeViolations;
      task.protectedViolations = diff.protectedViolations;

      const applied = await applyIsolatedChanges({
        taskId,
        workspaceRoot,
        dataDir: this.dataDir,
        isolationState: task.isolationState,
        changedFiles: diff.changedFiles,
        liveBaselineHashes: task.liveBaselineHashes,
        config,
        allowProtectedOverride,
      });

      if (!applied.ok) {
        this.saveTask(workspaceRoot, task);
        return applied;
      }

      task.landed = true;
      task.backupId = applied.backupId;
      await releaseFileOwnership(workspaceRoot, this.dataDir, taskId);
      this.saveTask(workspaceRoot, task);
      return {
        ok: true,
        taskId,
        action: "apply",
        ...applied,
        note: "Applied changes to workspace with backup. Complete independent verification and call bridge_accept before reporting completion.",
      };
    }

    throw new Error(`Unknown land action "${action}". Use apply, discard, or rollback.`);
  }

  recordAcceptance({
    workingDirectory,
    taskId,
    verificationStatus,
    verificationSummary = "",
    acceptanceStatus,
    acceptanceReason = "",
    overrideFailedTests = false,
  }) {
    const workspaceRoot = resolve(workingDirectory);
    const task = this.readTask(workspaceRoot, taskId);
    if (!SETTLED_STATUSES.has(task.status)) {
      throw new Error(`Cannot record verification/acceptance while task ${taskId} is ${task.status}`);
    }
    if (!["verified", "rejected", "pending"].includes(verificationStatus)) {
      throw new Error(`Invalid verificationStatus "${verificationStatus}". Use verified, rejected, or pending.`);
    }
    if (!["accepted", "rejected", "pending"].includes(acceptanceStatus)) {
      throw new Error(`Invalid acceptanceStatus "${acceptanceStatus}". Use accepted, rejected, or pending.`);
    }
    if (acceptanceStatus === "accepted") {
      if (verificationStatus !== "verified") {
        throw new Error("Cannot mark finalAcceptance as 'accepted' unless independentVerification is 'verified'.");
      }
      if (task.testsPassed === false && !overrideFailedTests) {
        throw new Error("Cannot accept task when independent tests failed (testsPassed === false). Fix issues first or provide explicit overrideFailedTests with reason.");
      }
    }

    const now = new Date().toISOString();
    task.independentVerification = {
      status: verificationStatus,
      verifiedBy: "antigravity",
      summary: verificationSummary,
      checkedAt: now,
    };
    task.finalAcceptance = {
      status: acceptanceStatus,
      reason: acceptanceReason,
      decidedAt: now,
    };
    this.saveTask(workspaceRoot, task);
    return task;
  }

  async cancelTask({ workingDirectory, taskId }) {
    const workspaceRoot = resolve(workingDirectory);
    this.ensureRecovered(workspaceRoot);
    const task = this.readTask(workspaceRoot, taskId);
    if (SETTLED_STATUSES.has(task.status)) {
      return { ok: true, alreadySettled: true, task };
    }

    const active = this.activeRuns.get(taskId);
    if (active) {
      active.abortController.abort();
      let cancelTimer;
      try {
        await Promise.race([
          active.promise,
          new Promise((r) => {
            cancelTimer = setTimeout(r, 4000);
            cancelTimer.unref?.();
          }),
        ]);
      } finally {
        if (cancelTimer) clearTimeout(cancelTimer);
      }
    } else if (task.pid && isPidAlive(task.pid)) {
      killProcessGroup(task.pid, "SIGTERM");
      await new Promise((r) => setTimeout(r, 1500));
      if (isPidAlive(task.pid)) killProcessGroup(task.pid, "SIGKILL");
      task.pid = null;
      task.status = "CANCELLED";
      task.errorCategory = "CANCELLED";
      task.errorMessage = "Cancelled by caller";
      task.finishedAt = new Date().toISOString();
      this.saveTask(workspaceRoot, task);
    } else {
      task.status = "CANCELLED";
      task.errorCategory = "CANCELLED";
      task.errorMessage = "Cancelled before worker start";
      task.finishedAt = new Date().toISOString();
      this.saveTask(workspaceRoot, task);
    }
    await releaseFileOwnership(workspaceRoot, this.dataDir, taskId);
    return { ok: true, task: this.readTask(workspaceRoot, taskId) };
  }

  async retryTask({
    workingDirectory,
    taskId,
    correctionPrompt = "",
    model = null,
    resumeSession = true,
    maxTurns = null,
    timeoutSeconds = null,
    background = false,
  }) {
    const workspaceRoot = resolve(workingDirectory);
    this.ensureRecovered(workspaceRoot);
    const task = this.readTask(workspaceRoot, taskId);
    if (!SETTLED_STATUSES.has(task.status)) {
      throw new Error(`Cannot retry task ${taskId} while status is ${task.status}`);
    }
    const retriesUsed = Math.max(0, (task.attempt || 1) - 1);
    if (retriesUsed >= task.maxRetries) {
      throw Object.assign(
        new Error(`Retry limit reached for task ${taskId} (retries used ${retriesUsed}/${task.maxRetries}, total attempts ${task.attempt}).`),
        { code: "RETRY_LIMIT_REACHED" }
      );
    }
    if (task.discarded) {
      throw new Error(`Cannot retry task ${taskId}: isolated workspace was already discarded.`);
    }

    const config = loadWorkspaceConfig(workspaceRoot);
    const binRes = await resolveCmdBinary();
    if (!binRes.found) throw Object.assign(new Error(binRes.error), { code: "CLI_NOT_FOUND" });
    const auth = await getCmdAuthStatus(binRes.path);
    if (!auth.authenticated) throw Object.assign(new Error(auth.error || "Command Code is not authenticated"), { code: "AUTH_ERROR" });

    // Explicit model validation if user/orchestrator selected a new model; never silent fallback
    let targetModel = task.requestedModel;
    if (model) {
      const check = await verifyModelAvailability(binRes.path, this.dataDir, model, { ttlMs: config.modelCacheTtlMs });
      if (!check.ok) throw Object.assign(new Error(check.message), { code: check.errorCode, suggestions: check.suggestions });
      targetModel = check.resolvedModel;
    }

    if (!existsSync(task.isolatedPath)) {
      throw new Error(`Isolated workspace path no longer exists: ${task.isolatedPath}`);
    }

    const roleProfile = resolveRoleProfile(task.role);

    task.retryHistory.push({
      attempt: task.attempt,
      status: task.status,
      exitCode: task.exitCode,
      errorCategory: task.errorCategory,
      errorMessage: task.errorMessage,
      finishedAt: task.finishedAt,
    });
    task.attempt += 1;
    task.model = targetModel || task.model;
    task.requestedModel = targetModel;
    task.finishedAt = null;
    task.independentVerification = { status: "pending", verifiedBy: null, summary: "", checkedAt: null };
    task.finalAcceptance = { status: "pending", reason: "", decidedAt: null };
    this.saveTask(workspaceRoot, task);

    if (!task.readOnly) {
      await acquireFileOwnership(workspaceRoot, this.dataDir, taskId, task.relevantFiles, true);
    }

    const useResume = Boolean(resumeSession && task.sessionId);
    const prompt = useResume
      ? [
          correctionPrompt ? `[CORRECTION / CONTINUATION INSTRUCTIONS]\n${correctionPrompt}` : "Continue and complete the previously interrupted or incomplete task cleanly.",
          "",
          "[REMINDER]",
          "Inspect current workspace state, complete all requirements, run checks, and report exact outcomes.",
        ].join("\n")
      : buildDelegationPrompt({
          task: correctionPrompt ? `${task.description}\n\n[CORRECTION FEEDBACK]\n${correctionPrompt}` : task.description,
          roleProfile,
          workingDirectory: workspaceRoot,
          isolatedPath: task.isolatedPath,
          relevantFiles: task.relevantFiles,
          context: task.context,
          allowWrites: !task.readOnly,
        });

    const runPromise = this._executeAttempt({
      bin: binRes.path,
      workspaceRoot,
      taskId,
      prompt,
      model: targetModel,
      effort: task.effort,
      maxTurns: maxTurns || roleProfile.defaultMaxTurns || config.defaultMaxTurns || 30,
      readOnly: task.readOnly,
      planMode: roleProfile.planMode,
      timeoutSeconds: timeoutSeconds || config.defaultTimeoutSeconds || 300,
      resumeSessionId: useResume ? task.sessionId : null,
      config,
    });

    if (background) {
      await new Promise((r) => setTimeout(r, 50));
      return this.readTask(workspaceRoot, taskId);
    }
    return await runPromise;
  }

  async cleanup({ workingDirectory, olderThanDays = 7, includeDiscardedTasks = false }) {
    const workspaceRoot = resolve(workingDirectory);
    this.ensureRecovered(workspaceRoot);
    const tasks = this.listTasks(workspaceRoot);
    const cutoff = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;
    const cleanedWorkspaces = [];
    const cleanedTasks = [];

    for (const task of tasks) {
      if (!SETTLED_STATUSES.has(task.status)) continue;
      const ts = Date.parse(task.finishedAt || task.updatedAt || task.startedAt || "") || 0;
      const expired = olderThanDays === 0 || (ts > 0 && ts < cutoff);
      if ((task.landed || expired) && !task.discarded && task.isolationMode !== "none") {
        cleanupIsolation(task.isolationState);
        task.discarded = true;
        this.saveTask(workspaceRoot, task);
        cleanedWorkspaces.push(task.taskId);
      }
      if (includeDiscardedTasks && expired && task.discarded) {
        rmSync(this.taskDir(workspaceRoot, task.taskId), { recursive: true, force: true });
        cleanedTasks.push(task.taskId);
      }
    }

    return { ok: true, cleanedWorkspaces, cleanedTasks };
  }
}
