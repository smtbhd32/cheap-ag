#!/usr/bin/env node
import { createInterface } from "node:readline";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  getCmdAuthStatus,
  getCmdVersion,
  listCmdModels,
  ROLE_PROFILES,
  resolveCmdBinary,
  verifyModelAvailability,
} from "./lib/cmd-adapter.mjs";
import { loadWorkspaceConfig, PLUGIN_NAME, PLUGIN_VERSION, redact, resolveDataDir } from "./lib/common.mjs";
import { inspectGitRepo } from "./lib/isolation.mjs";
import { TaskManager } from "./lib/task-store.mjs";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"];
const manager = new TaskManager();

const SERVER_INSTRUCTIONS = `AGY Command Code Bridge delegates coding, debugging, research, testing, review, and architecture tasks to Command Code CLI (cmd) while keeping Google Antigravity as the primary orchestrator and quality-control authority.

Mandatory Rules:
1. Never invent models or silently fall back to another model/provider. Verify availability with bridge_list_models or bridge_doctor.
2. Run write tasks in isolated workspaces (default: auto -> git-worktree or non-git snapshot). Do not introduce Git into non-Git projects.
3. Command Code is NOT the sole judge of its own work. After bridge_delegate completes, inspect changed files (bridge_task_diff), review code directly, run independent tests (bridge_verify), land safely (bridge_land), and explicitly record verification/acceptance (bridge_accept).
4. Always distinguish clearly in final user reports between: workerReportedSuccess, testsExecuted, testsPassed, independentVerification, and finalAcceptance.`;

function formatTaskSummary(task) {
  return {
    taskId: task.taskId,
    status: task.status,
    role: task.role,
    executionMode: task.executionMode,
    model: task.model,
    effort: task.effort,
    permissionMode: task.permissionMode,
    isolationMode: task.isolationMode,
    workingDirectory: task.workingDirectory,
    isolatedPath: task.isolatedPath,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    durationMs: task.durationMs,
    attempt: task.attempt,
    maxRetries: task.maxRetries,
    sessionId: task.sessionId,
    exitCode: task.exitCode,
    errorCategory: task.errorCategory,
    errorMessage: task.errorMessage ? redact(task.errorMessage) : null,
    turnCount: task.turnCount,
    usage: task.usage,
    workerReportedSuccess: task.workerReportedSuccess,
    workerSummary: redact(task.workerSummary || ""),
    changedFiles: task.changedFiles || [],
    scopeViolations: task.scopeViolations || [],
    protectedViolations: task.protectedViolations || [],
    testsExecuted: task.testsExecuted || [],
    testsPassed: task.testsPassed,
    independentVerification: task.independentVerification,
    finalAcceptance: task.finalAcceptance,
    landed: task.landed,
    discarded: task.discarded,
    backupId: task.backupId,
    blockedToolsCount: (task.blockedTools || []).length,
    logs: task.logs,
  };
}

const TOOLS = [
  {
    name: "bridge_doctor",
    description:
      "Check Command Code CLI availability, version, authentication status, Git/non-Git workspace isolation capability, and optionally verify a specific model.",
    inputSchema: {
      type: "object",
      properties: {
        workingDirectory: { type: "string", description: "Workspace path to inspect (defaults to current working directory)" },
        model: { type: "string", description: "Optional Command Code model ID or short name to validate strictly" },
        refreshModels: { type: "boolean", description: "Bypass cached model catalog when checking model" },
      },
    },
  },
  {
    name: "bridge_list_models",
    description:
      "Query live available models from `cmd --list-models` (cached briefly under PLUGIN_DATA). Supports optional query filter and refresh.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional substring filter on model id, category, or description" },
        refresh: { type: "boolean", description: "Force live refresh from `cmd --list-models`" },
      },
    },
  },
  {
    name: "bridge_delegate",
    description:
      "Delegate a coding, debugging, research, testing, review, or architecture task to an isolated Command Code session. Returns structured results and changed-file info; never auto-accepts or auto-lands.",
    inputSchema: {
      type: "object",
      required: ["task", "workingDirectory"],
      properties: {
        task: { type: "string", description: "Clear task instructions and acceptance criteria" },
        workingDirectory: { type: "string", description: "Absolute path to the target project workspace" },
        relevantFiles: {
          type: "array",
          items: { type: "string" },
          description: "Relevant file/dir paths (relative to workingDirectory) for context & file ownership tracking",
        },
        context: { type: "string", description: "Additional architectural, constraint, or error context" },
        role: {
          type: "string",
          enum: Object.keys(ROLE_PROFILES),
          description: "Session role profile (researcher/reviewer/architect default read-only; developer/debugger/tester default isolated-write)",
        },
        model: { type: "string", description: "Exact Command Code model ID or short name (verified strictly; no silent fallback)" },
        effort: {
          type: "string",
          enum: ["off", "low", "medium", "high", "xhigh", "max"],
          description: "Optional reasoning effort level",
        },
        permissionMode: {
          type: "string",
          enum: ["read-only", "isolated-write", "workspace-write"],
          description: "Permission boundary; default depends on role. workspace-write requires explicit approval",
        },
        isolationMode: {
          type: "string",
          enum: ["auto", "git-worktree", "snapshot", "none"],
          description: "Isolation strategy (auto uses git-worktree if Git repo has commits & allowed, else non-Git snapshot copy)",
        },
        approvedUnisolatedWrites: {
          type: "boolean",
          description: "Must be explicitly true (and enabled in project config) to permit unisolated workspace-write execution",
        },
        allowConcurrentOverlap: {
          type: "boolean",
          description: "Allow starting even if another active/unlanded write task overlaps relevantFiles",
        },
        maxTurns: { type: "integer", minimum: 1, maximum: 100, description: "Max turns in cmd -p (default 20-35 by role)" },
        timeoutSeconds: { type: "integer", minimum: 5, maximum: 3600, description: "Wall-clock timeout in seconds (default 300)" },
        maxRetries: { type: "integer", minimum: 0, maximum: 10, description: "Maximum retry count for bridge_retry (default 2)" },
        background: { type: "boolean", description: "If true, return immediately with RUNNING status and taskId" },
      },
    },
  },
  {
    name: "bridge_task_status",
    description:
      "Retrieve current task status, execution logs/progress, or list all tasks for a workspace. Supports optional bounded waiting (`waitSeconds`) for background tasks.",
    inputSchema: {
      type: "object",
      required: ["workingDirectory"],
      properties: {
        workingDirectory: { type: "string", description: "Workspace directory path" },
        taskId: { type: "string", description: "Task ID (omit to list all tasks in this workspace)" },
        waitSeconds: { type: "integer", minimum: 0, maximum: 300, description: "Optional seconds to wait for a running task to settle" },
      },
    },
  },
  {
    name: "bridge_task_result",
    description:
      "Retrieve the full structured task result including explicit distinction between workerReportedSuccess, testsExecuted, testsPassed, independentVerification, and finalAcceptance.",
    inputSchema: {
      type: "object",
      required: ["workingDirectory", "taskId"],
      properties: {
        workingDirectory: { type: "string" },
        taskId: { type: "string" },
        includeLogsTail: { type: "integer", minimum: 0, maximum: 200, description: "Optional number of recent progress lines" },
      },
    },
  },
  {
    name: "bridge_task_diff",
    description:
      "Inspect changed files, scope violations, protected-path violations, and unified diff patch produced in the isolated workspace.",
    inputSchema: {
      type: "object",
      required: ["workingDirectory", "taskId"],
      properties: {
        workingDirectory: { type: "string" },
        taskId: { type: "string" },
        maxPatchChars: { type: "integer", minimum: 500, maximum: 200000, description: "Max patch characters to return (default 40000)" },
      },
    },
  },
  {
    name: "bridge_verify",
    description:
      "Independently execute test, lint, or verification commands in the task's isolated workspace (default) or live workspace, updating testsExecuted and testsPassed.",
    inputSchema: {
      type: "object",
      required: ["workingDirectory", "taskId", "commands"],
      properties: {
        workingDirectory: { type: "string" },
        taskId: { type: "string" },
        commands: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Shell commands to run independently (executed sequentially; stops at first failure)",
        },
        target: {
          type: "string",
          enum: ["isolated", "live"],
          description: "Run inside isolated task directory (default) or live workspace after landing",
        },
        timeoutSeconds: { type: "integer", minimum: 5, maximum: 600 },
      },
    },
  },
  {
    name: "bridge_land",
    description:
      "Integrate verified isolated changes into the live workspace with conflict detection and pre-apply backup (`apply`), discard isolated workspace (`discard`), or restore a pre-land backup (`rollback`).",
    inputSchema: {
      type: "object",
      required: ["workingDirectory", "action"],
      properties: {
        workingDirectory: { type: "string" },
        taskId: { type: "string", description: "Required for apply/discard; optional for rollback" },
        action: { type: "string", enum: ["apply", "discard", "rollback"] },
        backupId: { type: "string", description: "Backup ID returned by apply (required for rollback)" },
        allowProtectedOverride: {
          type: "boolean",
          description: "Explicitly allow overwriting lockfiles/protected paths (default false)",
        },
      },
    },
  },
  {
    name: "bridge_accept",
    description:
      "Record Antigravity's independent verification and final acceptance verdict after inspecting code, diff, scope compliance, and test runs.",
    inputSchema: {
      type: "object",
      required: ["workingDirectory", "taskId", "verificationStatus", "acceptanceStatus"],
      properties: {
        workingDirectory: { type: "string" },
        taskId: { type: "string" },
        verificationStatus: { type: "string", enum: ["verified", "rejected", "pending"] },
        verificationSummary: { type: "string", description: "What Antigravity inspected and verified" },
        acceptanceStatus: { type: "string", enum: ["accepted", "rejected", "pending"] },
        acceptanceReason: { type: "string", description: "Reason for acceptance or rejection" },
        overrideFailedTests: { type: "boolean", description: "Required true only if explicitly accepting despite failed tests" },
      },
    },
  },
  {
    name: "bridge_cancel",
    description: "Cancel a running or waiting delegated task (terminates worker process group cleanly while preserving logs and sessionId).",
    inputSchema: {
      type: "object",
      required: ["workingDirectory", "taskId"],
      properties: {
        workingDirectory: { type: "string" },
        taskId: { type: "string" },
      },
    },
  },
  {
    name: "bridge_retry",
    description:
      "Retry a failed, timed-out, or cancelled task within its configured retry limit (with optional correction instructions, session resume, or explicit model selection).",
    inputSchema: {
      type: "object",
      required: ["workingDirectory", "taskId"],
      properties: {
        workingDirectory: { type: "string" },
        taskId: { type: "string" },
        correctionPrompt: { type: "string", description: "Specific error/correction guidance for the retry" },
        model: { type: "string", description: "Explicit replacement model ID (never chosen silently)" },
        resumeSession: { type: "boolean", description: "Resume prior Command Code sessionId if present (default true)" },
        maxTurns: { type: "integer", minimum: 1, maximum: 100 },
        timeoutSeconds: { type: "integer", minimum: 5, maximum: 3600 },
        background: { type: "boolean" },
      },
    },
  },
  {
    name: "bridge_cleanup",
    description:
      "Clean up finished/landed/expired isolated workspaces and old task artifacts without affecting running or unreviewed tasks.",
    inputSchema: {
      type: "object",
      required: ["workingDirectory"],
      properties: {
        workingDirectory: { type: "string" },
        olderThanDays: { type: "number", minimum: 0, description: "Clean settled unlanded workspaces older than N days (default 7)" },
        includeDiscardedTasks: { type: "boolean", description: "Also purge expired discarded task metadata directories" },
      },
    },
  },
];

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
}

function toolOk(payload) {
  const text = redact(typeof payload === "string" ? payload : JSON.stringify(payload, null, 2));
  return { content: [{ type: "text", text }], isError: false };
}

function toolErr(err) {
  const obj = {
    ok: false,
    errorCode: err.code || "BRIDGE_ERROR",
    message: redact(err.message || String(err)),
    ...(err.suggestions ? { suggestions: err.suggestions } : {}),
    ...(err.conflicts ? { conflicts: err.conflicts } : {}),
  };
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], isError: true };
}

async function handleToolCall(name, args = {}, extraMeta = {}) {
  const progressToken = extraMeta?.progressToken;
  const emitProgress = (progress, message) => {
    if (progressToken !== undefined) {
      sendMessage({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken, progress, message: redact(message) },
      });
    }
  };

  switch (name) {
    case "bridge_doctor": {
      const wd = resolve(args.workingDirectory || process.cwd());
      const binRes = await resolveCmdBinary();
      if (!binRes.found) {
        return toolOk({
          ok: false,
          cliInstalled: false,
          errorCode: "CLI_NOT_FOUND",
          message: binRes.error,
          dataDir: resolveDataDir(),
          workingDirectory: wd,
        });
      }
      const versionInfo = await getCmdVersion(binRes.path);
      const auth = await getCmdAuthStatus(binRes.path);
      const gitInfo = existsSync(wd) ? inspectGitRepo(wd) : { isGit: false, reason: "Working directory not found" };
      let config = null;
      let configError = null;
      try {
        if (existsSync(wd)) config = loadWorkspaceConfig(wd);
      } catch (e) {
        configError = e.message;
      }
      let modelCheck = null;
      if (args.model && auth.authenticated) {
        modelCheck = await verifyModelAvailability(binRes.path, resolveDataDir(), args.model, {
          refresh: Boolean(args.refreshModels),
        });
      }
      return toolOk({
        ok: Boolean(binRes.found && auth.authenticated && !configError && (!modelCheck || modelCheck.ok)),
        plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
        cliInstalled: true,
        cliPath: binRes.path,
        cliVersion: versionInfo.version,
        authenticated: auth.authenticated,
        authUser: auth.user || null,
        defaultModel: auth.defaultModel || null,
        authError: auth.error || null,
        dataDir: resolveDataDir(),
        workingDirectory: wd,
        git: gitInfo,
        recommendedIsolation: gitInfo.usableForWorktree && config?.allowGit !== false ? "git-worktree" : "snapshot",
        config,
        configError,
        modelCheck,
        supportedRoles: Object.keys(ROLE_PROFILES),
        directInternalSubagentCli: false,
      });
    }

    case "bridge_list_models": {
      const binRes = await resolveCmdBinary();
      if (!binRes.found) return toolErr(Object.assign(new Error(binRes.error), { code: "CLI_NOT_FOUND" }));
      const { models, cached, fetchedAt } = await listCmdModels(binRes.path, resolveDataDir(), {
        refresh: Boolean(args.refresh),
      });
      const q = args.query ? String(args.query).toLowerCase() : "";
      const filtered = q
        ? models.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.category.toLowerCase().includes(q) ||
              m.description.toLowerCase().includes(q)
          )
        : models;
      return toolOk({
        ok: true,
        total: models.length,
        matched: filtered.length,
        cached,
        fetchedAt,
        models: filtered,
      });
    }

    case "bridge_delegate": {
      const task = await manager.submitTask({
        ...args,
        onProgress: emitProgress,
      });
      return toolOk({ ok: true, task: formatTaskSummary(task) });
    }

    case "bridge_task_status": {
      const res = await manager.getTaskStatus(args);
      if (res.tasks) {
        return toolOk({
          ok: true,
          count: res.tasks.length,
          tasks: res.tasks.map(formatTaskSummary),
        });
      }
      return toolOk({
        ok: true,
        task: formatTaskSummary(res.task),
        recentProgress: res.recentProgress,
      });
    }

    case "bridge_task_result": {
      const task = manager.readTask(args.workingDirectory, args.taskId);
      const tailCount = Number(args.includeLogsTail ?? 20);
      let recentProgress = [];
      if (tailCount > 0 && task.logs?.progressFile && existsSync(task.logs.progressFile)) {
        recentProgress = readFileSync(task.logs.progressFile, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(-tailCount);
      }
      return toolOk({
        ok: true,
        task: formatTaskSummary(task),
        verificationBreakdown: {
          workerReportedSuccess: task.workerReportedSuccess,
          testsExecuted: task.testsExecuted || [],
          testsPassed: task.testsPassed,
          independentVerification: task.independentVerification,
          finalAcceptance: task.finalAcceptance,
        },
        recentProgress,
      });
    }

    case "bridge_task_diff": {
      const diff = manager.getTaskDiff(args);
      const maxChars = Number(args.maxPatchChars || 40000);
      const truncated = diff.patch.length > maxChars;
      return toolOk({
        ok: true,
        ...diff,
        patch: truncated ? diff.patch.slice(0, maxChars) + "\n... [diff truncated]" : diff.patch,
        patchTruncated: truncated,
      });
    }

    case "bridge_verify": {
      const result = await manager.runIndependentChecks(args);
      return toolOk({ ok: true, verificationRun: result });
    }

    case "bridge_land": {
      const result = await manager.landTask(args);
      return toolOk(result);
    }

    case "bridge_accept": {
      const task = manager.recordAcceptance(args);
      return toolOk({
        ok: true,
        taskId: task.taskId,
        independentVerification: task.independentVerification,
        finalAcceptance: task.finalAcceptance,
        testsExecuted: task.testsExecuted,
        testsPassed: task.testsPassed,
      });
    }

    case "bridge_cancel": {
      const res = await manager.cancelTask(args);
      return toolOk({ ok: true, ...res, task: formatTaskSummary(res.task) });
    }

    case "bridge_retry": {
      const task = await manager.retryTask(args);
      return toolOk({ ok: true, task: formatTaskSummary(task) });
    }

    case "bridge_cleanup": {
      const res = await manager.cleanup(args);
      return toolOk(res);
    }

    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: "UNKNOWN_TOOL" });
  }
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

  // Notifications have no id
  if (msg.id === undefined || msg.id === null) {
    return;
  }

  try {
    switch (msg.method) {
      case "initialize": {
        const clientProto = msg.params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(clientProto)
          ? clientProto
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        sendResult(msg.id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          instructions: SERVER_INSTRUCTIONS,
        });
        break;
      }
      case "ping": {
        sendResult(msg.id, {});
        break;
      }
      case "tools/list": {
        sendResult(msg.id, { tools: TOOLS });
        break;
      }
      case "tools/call": {
        const toolName = msg.params?.name;
        const toolArgs = msg.params?.arguments || {};
        const extraMeta = msg.params?._meta || {};
        try {
          const result = await handleToolCall(toolName, toolArgs, extraMeta);
          sendResult(msg.id, result);
        } catch (err) {
          sendResult(msg.id, toolErr(err));
        }
        break;
      }
      default: {
        sendError(msg.id, -32601, `Method not found: ${msg.method}`);
      }
    }
  } catch (err) {
    sendError(msg.id, -32603, redact(err.message || "Internal server error"));
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[${PLUGIN_NAME}] Invalid JSON-RPC line: ${err.message}\n`);
    return;
  }
  void handleRequest(parsed);
});

rl.on("close", () => {
  process.exit(0);
});
