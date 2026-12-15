import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { killProcessGroup, redact, readJsonSafe, writeJsonAtomic } from "./common.mjs";

const execFileAsync = promisify(execFile);

/**
 * Verified Command Code CLI headless exit codes (`ER` in command-code v1.96.1).
 */
export const CMD_EXIT_CODES = {
  0: { name: "SUCCESS", message: "Completed successfully" },
  1: { name: "ERROR", message: "Generic error or model refusal" },
  3: { name: "AUTH_ERROR", message: "Authentication failed (run `cmd login` or set COMMAND_CODE_API_KEY)" },
  4: { name: "PERMISSION_DENIED", message: "Permission denied or spend/model restriction reached" },
  5: { name: "RATE_LIMITED", message: "Rate limit or quota window reached" },
  6: { name: "CONNECTION_ERROR", message: "Connection failure reaching Command Code API" },
  7: { name: "SERVER_ERROR", message: "Upstream Command Code server error (5xx)" },
  8: { name: "MAX_TURNS_REACHED", message: "Reached --max-turns limit before finishing" },
  9: { name: "NO_RESPONSE", message: "Model completed with empty response" },
  10: { name: "INSUFFICIENT_CREDITS", message: "Insufficient Command Code credits" },
  130: { name: "INTERRUPTED", message: "Process interrupted (SIGINT/SIGTERM)" },
};

/**
 * Role profiles mapped to isolated Command Code sessions.
 * Note: `cmd` does not expose a CLI flag to bypass the top-level agent and invoke internal subagents directly,
 * so each role runs as an explicit isolated Command Code session with bounded permissions.
 */
export const ROLE_PROFILES = {
  developer: {
    id: "developer",
    executionMode: "isolated-session",
    readOnly: false,
    planMode: false,
    defaultMaxTurns: 35,
    systemInstruction:
      "You are acting in the Developer role inside an isolated workspace. Implement the assigned task cleanly, adhere to existing project conventions, make minimal targeted changes within the requested scope, and run relevant checks before reporting.",
  },
  debugger: {
    id: "debugger",
    executionMode: "isolated-session",
    readOnly: false,
    planMode: false,
    defaultMaxTurns: 35,
    systemInstruction:
      "You are acting in the Debugger role inside an isolated workspace. Reproduce the bug, diagnose root cause rather than masking symptoms, implement a minimal fix, and add or run regression tests verifying the fix.",
  },
  researcher: {
    id: "researcher",
    executionMode: "isolated-session",
    readOnly: true,
    planMode: false,
    defaultMaxTurns: 20,
    systemInstruction:
      "You are acting in the read-only Researcher role. Inspect files, search code, and answer with exact file paths, line numbers, symbols, and verified observations. Do NOT attempt to edit files or run mutating commands.",
  },
  tester: {
    id: "tester",
    executionMode: "isolated-session",
    readOnly: false,
    planMode: false,
    defaultMaxTurns: 30,
    systemInstruction:
      "You are acting in the Tester role inside an isolated workspace. Write or expand focused tests covering edge cases and regressions, run the test suite, and report exact commands executed and pass/fail counts.",
  },
  reviewer: {
    id: "reviewer",
    executionMode: "isolated-session",
    readOnly: true,
    planMode: false,
    defaultMaxTurns: 20,
    systemInstruction:
      "You are acting in the read-only Code Reviewer role. Audit the workspace code and changes for correctness, edge cases, security risks, and requirement compliance. Do NOT modify files.",
  },
  architect: {
    id: "architect",
    executionMode: "isolated-session",
    readOnly: true,
    planMode: true,
    defaultMaxTurns: 20,
    systemInstruction:
      "You are acting in the read-only Architect role. Inspect the codebase, design a clear modular architecture and step-by-step plan with trade-offs and affected files, without modifying files.",
  },
};

export function resolveRoleProfile(roleName = "developer") {
  const key = String(roleName || "developer").trim().toLowerCase();
  const profile = ROLE_PROFILES[key];
  if (!profile) {
    throw new Error(`Unknown role "${roleName}". Valid roles: ${Object.keys(ROLE_PROFILES).join(", ")}`);
  }
  return profile;
}

/**
 * Resolves the `cmd` executable path without falling back silently to another tool.
 */
export async function resolveCmdBinary(explicitBin) {
  const candidate = explicitBin || process.env.CMD_BRIDGE_BIN || "cmd";
  if (candidate.includes("/")) {
    const abs = resolve(candidate);
    if (!existsSync(abs)) {
      return { found: false, path: abs, error: `Configured Command Code binary not found: ${abs}` };
    }
    return { found: true, path: abs };
  }
  try {
    const { stdout } = await execFileAsync("which", [candidate], { timeout: 5000 });
    const resolved = stdout.trim().split("\n")[0];
    if (resolved) return { found: true, path: resolved };
  } catch {
    // fallback to standard user/system binary locations (helpful when GUI apps omit shell nvm PATH)
  }

  // Only probe standard non-explicit directories if no explicit path was supplied
  if (!explicitBin && !process.env.CMD_BRIDGE_BIN) {
    const home = homedir();
    const candidates = [
      join(home, ".local", "bin", candidate),
      join(home, ".npm-global", "bin", candidate),
      `/usr/local/bin/${candidate}`,
      `/opt/homebrew/bin/${candidate}`,
    ];
    const nvmDir = join(home, ".nvm", "versions", "node");
    if (existsSync(nvmDir)) {
      try {
        const versions = readdirSync(nvmDir).sort().reverse();
        for (const v of versions) {
          candidates.push(join(nvmDir, v, "bin", candidate));
        }
      } catch {
        // ignore
      }
    }
    for (const p of candidates) {
      if (existsSync(p)) return { found: true, path: p };
    }
  }
  return { found: false, path: null, error: `Command Code CLI ('${candidate}') not found on PATH` };
}

function envWithCmdDir(bin) {
  const binDir = dirname(bin);
  const curPath = process.env.PATH || "";
  const parts = curPath.split(":").filter(Boolean);
  const nextPath = binDir && binDir !== "." && !parts.includes(binDir) ? `${binDir}:${curPath}` : curPath;
  return { ...process.env, PATH: nextPath, NO_COLOR: "1", FORCE_COLOR: "0" };
}

/**
 * Runs a quick non-interactive CLI probe (`--version`, `status --json`, `--list-models`).
 */
async function execCmdSimple(bin, args, timeoutMs = 15000) {
  const { stdout, stderr } = await execFileAsync(bin, ["--no-auto-update", ...args], {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: envWithCmdDir(bin),
  });
  return { stdout: redact(stdout), stderr: redact(stderr) };
}

export async function getCmdVersion(bin) {
  const { stdout } = await execCmdSimple(bin, ["--version"], 10000);
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  const versionLine = [...lines].reverse().find((l) => /\d+\.\d+\.\d+/.test(l)) || lines[lines.length - 1] || "";
  const match = versionLine.match(/\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.]+)?/);
  return { raw: versionLine, version: match ? match[0] : versionLine };
}

export async function getCmdAuthStatus(bin) {
  try {
    const { stdout } = await execCmdSimple(bin, ["status", "--json"], 15000);
    const jsonLine = stdout.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
    if (!jsonLine) {
      return { authenticated: false, error: "Unable to parse `cmd status --json` output", raw: stdout.trim() };
    }
    const parsed = JSON.parse(jsonLine);
    return {
      authenticated: Boolean(parsed.authenticated),
      version: parsed.version || null,
      user: parsed.user || null,
      defaultModel: parsed.model || null,
      contextWindow: parsed.context_window || null,
    };
  } catch (err) {
    const stderr = redact(err.stderr || "");
    const stdout = redact(err.stdout || "");
    return {
      authenticated: false,
      error: (stderr || stdout || err.message || "Authentication check failed").trim(),
      exitCode: typeof err.code === "number" ? err.code : 1,
    };
  }
}

/**
 * Parses `cmd --list-models` output into structured model records.
 */
export function parseModelListOutput(rawText) {
  const models = [];
  let currentCategory = "General";
  let currentSection = "standard";
  const lines = rawText.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^Available models\b/i.test(line)) continue;
    if (/^Pass the full id/i.test(line) || /^cmd --model/i.test(line) || /^Docs:/i.test(line)) {
      currentSection = "footer";
      continue;
    }
    if (/^Decision models\b/i.test(line)) {
      currentCategory = "Decision models (headless only)";
      currentSection = "decision";
      continue;
    }
    if (currentSection === "footer" && !line.includes("  ")) continue;

    // Model line has >=2 spaces between id and description, e.g. "deepseek/deepseek-v4.1-flash  V4.1..."
    const m = line.match(/^([a-zA-Z0-9._:/-]+)\s{2,}(.+)$/);
    if (m) {
      const id = m[1];
      const description = m[2].trim();
      const shortName = id.includes("/") ? id.split("/").pop() : id;
      models.push({
        id,
        shortName,
        category: currentCategory,
        decisionOnly: currentSection === "decision",
        description,
      });
      continue;
    }

    // Category headers have no double-space description and no slash
    if (!line.includes("/") && line.length < 48 && !line.startsWith("Updated ")) {
      currentCategory = line;
    }
  }
  return models;
}

export async function listCmdModels(bin, dataDir, { refresh = false, ttlMs = 5 * 60 * 1000 } = {}) {
  const cachePath = dataDir ? join(dataDir, "models-cache.json") : null;
  if (!refresh && cachePath) {
    const cached = readJsonSafe(cachePath);
    if (cached && Array.isArray(cached.models) && cached.fetchedAt && Date.now() - cached.fetchedAt < ttlMs) {
      return { models: cached.models, cached: true, fetchedAt: new Date(cached.fetchedAt).toISOString() };
    }
  }
  const { stdout } = await execCmdSimple(bin, ["--list-models"], 25000);
  const models = parseModelListOutput(stdout);
  if (cachePath && models.length > 0) {
    writeJsonAtomic(cachePath, { fetchedAt: Date.now(), models });
  }
  return { models, cached: false, fetchedAt: new Date().toISOString() };
}

/**
 * Verifies model availability strictly against `cmd --list-models`.
 * Never silently falls back to a different model or provider.
 */
export async function verifyModelAvailability(bin, dataDir, requestedModel, opts = {}) {
  if (!requestedModel) return { ok: true, resolvedModel: null, note: "Using Command Code default configured model" };
  const { models } = await listCmdModels(bin, dataDir, opts);
  const exact = models.find((m) => m.id === requestedModel || m.shortName === requestedModel);
  if (exact) {
    return { ok: true, resolvedModel: exact.id, modelInfo: exact };
  }
  const lower = requestedModel.toLowerCase();
  const suggestions = models
    .filter((m) => m.id.toLowerCase().includes(lower) || m.shortName.toLowerCase().includes(lower))
    .slice(0, 5)
    .map((m) => m.id);
  return {
    ok: false,
    errorCode: "MODEL_UNAVAILABLE",
    message: `Model "${requestedModel}" is not available in Command Code catalog (${models.length} models checked). Silent fallback is disabled.${suggestions.length ? ` Closest matches: ${suggestions.join(", ")}` : ""}`,
    suggestions,
  };
}

/**
 * Builds a structured headless prompt containing role framing, context files, and constraints.
 */
export function buildDelegationPrompt({
  task,
  roleProfile,
  workingDirectory,
  isolatedPath,
  relevantFiles = [],
  context = "",
  allowWrites = false,
}) {
  const sections = [
    `[ROLE: ${roleProfile.id.toUpperCase()} | EXECUTION MODE: ${roleProfile.executionMode}]`,
    roleProfile.systemInstruction,
    "",
    `[WORKSPACE]`,
    `- Working directory: ${isolatedPath}`,
    ...(isolatedPath !== workingDirectory ? [`- Isolated copy of original workspace: ${workingDirectory}`] : []),
    `- Write permissions: ${allowWrites ? "Enabled inside this isolated workspace only." : "READ-ONLY. File write/edit and shell execution tools are blocked by headless permissions. If a write/shell tool is blocked, do NOT retry it — explain and stop."}`,
  ];

  if (Array.isArray(relevantFiles) && relevantFiles.length > 0) {
    sections.push("", "[RELEVANT FILES & CONTEXT]");
    for (const entry of relevantFiles) {
      if (typeof entry !== "string" || !entry.trim()) continue;
      const candidate = entry.startsWith("/") ? entry : join(isolatedPath, entry);
      let info = `- ${entry}`;
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          const raw = readFileSync(candidate, "utf8");
          const lines = raw.split(/\r?\n/);
          const preview = lines.slice(0, 120).join("\n");
          info += ` (${lines.length} lines)\n\`\`\`\n${redact(preview)}${lines.length > 120 ? "\n... (truncated; read full file in workspace)" : ""}\n\`\`\``;
        }
      } catch {
        // leave as path reference
      }
      sections.push(info);
    }
  }

  if (context && context.trim()) {
    sections.push("", "[ADDITIONAL PROJECT CONTEXT]", redact(context.trim()));
  }

  sections.push(
    "",
    "[ASSIGNED TASK]",
    task.trim(),
    "",
    "[REPORTING REQUIREMENTS]",
    "- Report exact files inspected or modified, commands/tests executed with outcomes, and any remaining uncertainties or blockers.",
    "- Do not fabricate test runs or claim unverified checks."
  );

  return sections.join("\n");
}

/**
 * Parses a single NDJSON line emitted by `cmd -p --output-format json`.
 */
export function parseCmdNdjsonLine(line) {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function classifyExitCode(exitCode, signal, timedOut, cancelled) {
  if (cancelled) return { category: "CANCELLED", message: "Task cancelled by caller" };
  if (timedOut) return { category: "TIMED_OUT", message: "Task exceeded timeout limit" };
  if (signal) return { category: "INTERRUPTED", message: `Terminated by signal ${signal}` };
  const mapped = CMD_EXIT_CODES[exitCode];
  if (mapped) return { category: mapped.name, message: mapped.message };
  return { category: "ERROR", message: `Exited with non-zero code ${exitCode}` };
}

/**
 * Executes Command Code headlessly in a detached process group and streams structured events.
 */
export function runCommandCode({
  bin,
  cwd,
  prompt,
  model,
  effort,
  maxTurns = 30,
  readOnly = true,
  planMode = false,
  resumeSessionId = null,
  timeoutSeconds = 300,
  onStart = null,
  onEvent = null,
  abortSignal = null,
}) {
  return new Promise((resolveRun) => {
    const args = [
      "-p",
      prompt,
      "--output-format",
      "json",
      "--no-auto-update",
      "--skip-onboarding",
      "--max-turns",
      String(Math.max(1, Number(maxTurns) || 30)),
    ];
    if (model) args.push("-m", model);
    if (effort) args.push("--effort", effort);
    if (planMode) args.push("--plan");
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    if (!readOnly) args.push("--yolo");

    const startedAt = Date.now();
    const child = spawn(bin, args, {
      cwd,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: envWithCmdDir(bin),
    });
    if (child.pid) onStart?.(child.pid);

    let stdoutBuf = "";
    let stderrBuf = "";
    const events = [];
    const toolCalls = [];
    const blockedTools = [];
    let sessionId = resumeSessionId || null;
    let finalResultFrame = null;
    let runEndResult = null;
    let lastTurn = 0;
    let timedOut = false;
    let cancelled = false;
    let killTimer = null;
    let timeoutTimer = null;
    let settled = false;

    const terminateGroup = () => {
      killProcessGroup(child.pid, "SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killProcessGroup(child.pid, "SIGKILL");
        }, 3000);
        killTimer.unref?.();
      }
    };

    const onAbort = () => {
      cancelled = true;
      terminateGroup();
    };
    if (abortSignal) {
      if (abortSignal.aborted) onAbort();
      else abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutSeconds > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateGroup();
      }, timeoutSeconds * 1000);
      timeoutTimer.unref?.();
    }

    const handleFrame = (frame) => {
      events.push(frame);
      if (frame.type === "event" && frame.event) {
        const ev = frame.event;
        if (ev.sessionId) sessionId = ev.sessionId;
        if (ev.type === "turn_start" && typeof ev.turnNumber === "number") lastTurn = ev.turnNumber;
        if (ev.type === "tool_queued") {
          toolCalls.push({ toolCallId: ev.toolCallId, toolName: ev.toolName, input: ev.input });
        }
        if (ev.type === "tool_hook_blocked") {
          blockedTools.push({ toolCallId: ev.toolCallId, toolName: ev.toolName, reason: redact(ev.hookOutput || "") });
        }
        if (ev.type === "run_end" && ev.result) {
          runEndResult = ev.result;
          if (ev.result.nextState?.sessionId) sessionId = ev.result.nextState.sessionId;
        }
        onEvent?.({ kind: "event", event: ev, sessionId, lastTurn });
      } else if (frame.type === "result") {
        finalResultFrame = frame;
        if (frame.sessionId) sessionId = frame.sessionId;
        onEvent?.({ kind: "result", result: frame, sessionId, lastTurn });
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        const frame = parseCmdNdjsonLine(line);
        if (frame) handleFrame(frame);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrBuf = (stderrBuf + redact(chunk)).slice(-256 * 1024);
      const sessMatch = chunk.match(/session:\s*([0-9a-f-]+)/i);
      if (sessMatch && !sessionId) sessionId = sessMatch[1];
    });

    const finalize = (exitCode, signal, spawnErr = null) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      abortSignal?.removeEventListener("abort", onAbort);

      if (stdoutBuf.trim()) {
        const tail = parseCmdNdjsonLine(stdoutBuf);
        if (tail) handleFrame(tail);
      }

      const code = spawnErr ? 1 : exitCode;
      const classification = spawnErr
        ? { category: spawnErr.code === "ENOENT" ? "CLI_NOT_FOUND" : "SPAWN_ERROR", message: spawnErr.message }
        : classifyExitCode(code, signal, timedOut, cancelled);

      const finalText = redact(
        finalResultFrame?.finalText ?? runEndResult?.finalText ?? ""
      );
      const errorText = redact(
        finalResultFrame?.error ?? (classification.category !== "SUCCESS" ? stderrBuf.trim() || classification.message : "")
      );
      const usage = finalResultFrame?.usage ?? runEndResult?.usage ?? null;
      const stopReason = finalResultFrame?.stopReason ?? runEndResult?.stopReason ?? null;
      const subtype = finalResultFrame?.subtype ?? (code === 0 ? "success" : "error");
      const ok = !timedOut && !cancelled && !spawnErr && code === 0 && subtype === "success";

      resolveRun({
        ok,
        pid: child.pid || null,
        exitCode: code,
        signal: signal || null,
        timedOut,
        cancelled,
        category: classification.category,
        categoryMessage: classification.message,
        sessionId,
        subtype,
        stopReason,
        turnCount: runEndResult?.turnCount ?? lastTurn,
        durationMs: finalResultFrame?.durationMs ?? Date.now() - startedAt,
        usage,
        finalText,
        error: errorText || null,
        stderr: stderrBuf.trim(),
        toolCalls,
        blockedTools,
        events,
      });
    };

    child.on("error", (err) => finalize(1, null, err));
    child.on("close", (code, sig) => finalize(code, sig));
  });
}
