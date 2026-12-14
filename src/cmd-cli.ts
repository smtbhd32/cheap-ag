import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { CatalogModel } from "./catalog.js";
import { redact } from "./credentials.js";
import { killProcessGroup, which } from "./platform.js";
import { modelName, type Limit, type WorkerModel } from "./routing.js";
import type { RunResult, Session, SessionResult, SessionTotals, Usage } from "./worker.js";

const execFileAsync = promisify(execFile);

const CLI_WORKER_PROMPT = `You implement the plan step marked >>> CURRENT STEP(S), in this repository, by editing files yourself.
- Stay within the step's files: and make precise edits. If you must edit anything else, report it under risks.
- Explore in as few calls as you can: read whole files and stop exploring as soon as you know which files to change, then make the change.
- Never install packages or run install commands.
- Never touch .git, .env* files or lockfiles. Never commit.
- If the step fixes a bug or a wrong behaviour, make the fix first, then write a small test showing the problem and run it with the step's check command.
- End your final message with exactly one fenced \`\`\`cheapag-result block holding:
summary: <what you did, at most 160 chars>
risks:
  - <assumptions or risks, or omit if none>
review: path/to/file.ts:1-20
missing:
  - <anything skipped, or omit if none>
repro: <command that runs reproduction test, or "n/a" if not a fix>
disagree: <where step and source disagree, or "none">
`;

const CLI_RESEARCH_PROMPT = `You answer one question about the code in this repository. You are read-only: read and search only, do not edit files or run mutating commands.
- Answer from the code itself, never from memory. Cite what you state as path:line or path:start-end, paths relative to the repository root.
- Stay within the scope and the word limit you are given.
- End your last message with exactly one fenced block:
\`\`\`cheapag-research
status: answer | unsure | partial
confidence: high | medium | low
refs: src/a.ts:18-42, src/b.ts:31
answer:
<your answer, in prose, within the word limit>
\`\`\`
`;

export type CmdCliStatus = {
  installed: boolean;
  authenticated: boolean;
  bin?: string;
  version?: string;
  user?: string;
  defaultModel?: string;
  error?: string;
};

/**
 * Resolves the Command Code (`cmd`) CLI binary without silently substituting another tool.
 */
export function resolveCmdBin(explicit?: string): string | undefined {
  const candidate = explicit || process.env.CHEAPAG_CMD_BIN || process.env.CMD_BRIDGE_BIN || "cmd";
  if (candidate.includes("/") || candidate.includes("\\")) {
    const abs = resolve(candidate);
    return existsSync(abs) ? abs : undefined;
  }
  const onPath = which(candidate);
  if (onPath) return onPath;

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
      for (const v of readdirSync(nvmDir).sort().reverse()) {
        candidates.push(join(nvmDir, v, "bin", candidate));
      }
    } catch {
      // ignore unreadable nvm directory
    }
  }
  return candidates.find((p) => existsSync(p));
}

function envWithCmd(bin: string): NodeJS.ProcessEnv {
  const dir = dirname(bin);
  const sep = process.platform === "win32" ? ";" : ":";
  const cur = (process.env.PATH ?? "").split(sep).filter(Boolean);
  const next = dir && dir !== "." && !cur.includes(dir) ? [dir, ...cur].join(sep) : (process.env.PATH ?? "");
  return { ...process.env, PATH: next, NO_COLOR: "1", FORCE_COLOR: "0" };
}

/** Verifies `cmd` binary presence, version, and active authentication (`cmd --no-auto-update status --json`). */
export async function checkCmdCli(): Promise<CmdCliStatus> {
  const bin = resolveCmdBin();
  if (!bin) {
    return { installed: false, authenticated: false, error: "Command Code CLI ('cmd') not found; install it or run npx cheap-agent login" };
  }
  try {
    const { stdout } = await execFileAsync(bin, ["--no-auto-update", "status", "--json"], {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      env: envWithCmd(bin),
    });
    const line = stdout.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
    if (!line) return { installed: true, authenticated: false, bin, error: "Unable to parse `cmd status --json` output" };
    const parsed = JSON.parse(line) as { authenticated?: unknown; version?: unknown; user?: unknown; model?: unknown };
    return {
      installed: true,
      authenticated: Boolean(parsed.authenticated),
      bin,
      version: typeof parsed.version === "string" ? parsed.version : undefined,
      user: typeof parsed.user === "string" ? parsed.user : undefined,
      defaultModel: typeof parsed.model === "string" ? parsed.model : undefined,
      ...(parsed.authenticated ? {} : { error: "Command Code CLI is not authenticated; run `cmd login`" }),
    };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    return {
      installed: true,
      authenticated: false,
      bin,
      error: redact((e.stderr || e.stdout || e.message || "cmd status failed").trim()),
    };
  }
}

/** Parses `cmd --no-auto-update --list-models` stdout into CatalogModel entries (excluding Decision-only models). */
export function parseCmdModels(rawText: string): CatalogModel[] {
  const out: CatalogModel[] = [];
  let inFooterOrDecision = false;
  let category = "Open Source";
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^Available models\b/i.test(line) || line.startsWith("Updated ")) continue;
    if (/^(?:Pass the full id|cmd --model|Docs:|Decision models)\b/i.test(line)) {
      inFooterOrDecision = true;
      continue;
    }
    const m = line.match(/^([a-zA-Z0-9._:/-]+)\s{2,}(.+)$/);
    if (m) {
      if (inFooterOrDecision) continue;
      const [, id, desc] = m;
      // Put Open Source models first in catalog ordering
      out.push({ id, name: `${category}: ${desc.trim()}`, input: 0, output: 0, context: 0, efforts: ["low", "medium", "high"] });
      continue;
    }
    if (!line.includes("/")) {
      category = line;
      inFooterOrDecision = false;
    }
  }
  return out;
}

/** Fetches live models from `cmd --no-auto-update --list-models`. */
export async function cmdCliModels(): Promise<CatalogModel[]> {
  const found = resolveCmdBin();
  if (!found) throw new Error("Command Code CLI ('cmd') not found; install it or run npx cheap-agent login");
  const bin: string = found;
  const { stdout } = await execFileAsync(bin, ["--no-auto-update", "--list-models"], {
    timeout: 25_000,
    maxBuffer: 8 * 1024 * 1024,
    env: envWithCmd(bin),
  });
  const models = parseCmdModels(redact(stdout));
  if (!models.length) throw new Error("`cmd --list-models` returned no coding models");
  return models;
}

function mapCmdTool(toolName: string, input: Record<string, unknown> | undefined) {
  const args = input ?? {};
  switch (toolName) {
    case "read_file":
      return { tool: "read", input: { filePath: String(args.path ?? args.filePath ?? args.file_path ?? "") } };
    case "shell_command":
      return { tool: "bash", input: { command: String(args.command ?? args.cmd ?? "") } };
    case "edit_file":
      return { tool: "edit", input: { filePath: String(args.path ?? args.filePath ?? args.file_path ?? "") } };
    case "write_file":
      return { tool: "write", input: { filePath: String(args.path ?? args.filePath ?? args.file_path ?? "") } };
    default:
      return { tool: toolName.toLowerCase(), input: args };
  }
}

/**
 * Opens a Session backed by the authenticated `cmd` CLI (`cmd -p --output-format json`).
 * Emits OpenCode-compatible events so `jobs.ts` and `research.ts` track turns, tools, repro, and spend identically.
 */
export async function openCmdCliSession(opts: {
  directory: string;
  model: WorkerModel;
  agent?: string;
  onEvent: (event: any, turns: number) => void;
  signal?: AbortSignal;
}): Promise<Session> {
  const found = resolveCmdBin();
  if (!found) throw new Error("Command Code CLI ('cmd') not found; install it or run npx cheap-agent login");
  const bin: string = found;

  const readOnly = opts.agent === "cheapag-research";
  let sessionID = `cmd-${randomBytes(4).toString("hex")}`;
  let realSessionId: string | undefined;
  let promptCount = 0;
  let turns = 0;
  let calls = 0;
  const usage: Usage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  const spend: Record<string, number> = {};
  const rejections: SessionTotals["rejections"] = [];

  async function run(prompt: string, model?: WorkerModel, interrupt?: AbortSignal, afterStop = false): Promise<RunResult> {
    const signal = afterStop ? undefined : opts.signal;
    if (signal?.aborted) return { text: "", error: "aborted" };

    const target = model ?? opts.model;
    const hadCmdDir = existsSync(join(opts.directory, ".commandcode"));
    const body = promptCount === 0 ? `${readOnly ? CLI_RESEARCH_PROMPT : CLI_WORKER_PROMPT}\n${prompt}` : prompt;
    promptCount++;

    const args = [
      "-p",
      body,
      "--output-format",
      "json",
      "--no-auto-update",
      "--skip-onboarding",
      "-m",
      target.id,
      ...(target.variant ? ["--effort", target.variant] : []),
      ...(realSessionId ? ["--resume", realSessionId] : []),
      ...(!readOnly ? ["--yolo"] : []),
    ];

    const pendingTools = new Map<string, { tool: string; input: Record<string, unknown> }>();
    let finalText = "";
    let resultError: string | undefined;
    let subtype: string | undefined;

    return await new Promise<RunResult>((resolveRun) => {
      const child = spawn(bin, args, {
        cwd: opts.directory,
        detached: true,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: envWithCmd(bin),
      });

      let settled = false;
      let stdoutBuf = "";
      let stderrBuf = "";
      let killTimer: NodeJS.Timeout | undefined;
      let abortedBySignal = false;
      let abortedByInterrupt = false;

      const terminate = () => {
        if (child.pid) killProcessGroup(child.pid, "SIGTERM");
        if (!killTimer) {
          killTimer = setTimeout(() => {
            if (child.pid && child.exitCode === null) killProcessGroup(child.pid, "SIGKILL");
          }, 3_000);
          killTimer.unref?.();
        }
      };
      const onStop = () => {
        abortedBySignal = true;
        terminate();
      };
      const onInterrupt = () => {
        abortedByInterrupt = true;
        terminate();
      };
      signal?.addEventListener("abort", onStop, { once: true });
      if (signal?.aborted) onStop();
      interrupt?.addEventListener("abort", onInterrupt, { once: true });
      if (interrupt?.aborted) onInterrupt();

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        let frame: any;
        try {
          frame = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (frame.type === "event" && frame.event) {
          const ev = frame.event;
          if (typeof ev.sessionId === "string") {
            sessionID = ev.sessionId;
            realSessionId = ev.sessionId;
          }
          if (ev.type === "turn_start") {
            turns++;
          } else if (ev.type === "tool_queued") {
            const mapped = mapCmdTool(String(ev.toolName ?? ""), ev.input);
            if (typeof ev.toolCallId === "string") pendingTools.set(ev.toolCallId, mapped);
          } else if (ev.type === "tool_execution_end") {
            calls++;
            const mapped = (typeof ev.toolCallId === "string" && pendingTools.get(ev.toolCallId)) || mapCmdTool(String(ev.toolName ?? ""), undefined);
            opts.onEvent({
              type: "message.part.updated",
              properties: {
                sessionID,
                part: { type: "tool", callID: ev.toolCallId ?? String(calls), tool: mapped.tool, state: { status: ev.isError ? "error" : "completed", input: mapped.input } },
              },
            }, turns);
          } else if (ev.type === "tool_hook_blocked") {
            rejections.push({ kind: "denied", permission: String(ev.toolName ?? "tool"), what: redact(String(ev.hookOutput ?? "")).slice(0, 200) });
          } else if (ev.type === "model_request_end" && ev.usage) {
            const u = ev.usage as Record<string, unknown>;
            const inputTok = Number(u.inputTokens ?? 0);
            const outputTok = Number(u.outputTokens ?? 0);
            const cacheR = Number(u.cacheReadTokens ?? 0);
            const cacheW = Number(u.cacheWriteTokens ?? 0);
            const cost = Number(u.costUsd ?? 0);
            usage.inputTokens += inputTok;
            usage.outputTokens += outputTok;
            usage.cacheRead += cacheR;
            usage.cacheWrite += cacheW;
            usage.costUsd += cost;
            const mKey = modelName(target);
            spend[mKey] = (spend[mKey] ?? 0) + cost;
            opts.onEvent({
              type: "message.updated",
              properties: { sessionID, info: { role: "assistant", cost, tokens: { input: inputTok, output: outputTok, reasoning: 0, cache: { read: cacheR, write: cacheW } } } },
            }, turns);
          } else if (ev.type === "run_end" && ev.result) {
            if (typeof ev.result.finalText === "string") finalText = ev.result.finalText;
            if (typeof ev.result.nextState?.sessionId === "string") {
              sessionID = ev.result.nextState.sessionId;
              realSessionId = ev.result.nextState.sessionId;
            }
          }
        } else if (frame.type === "result") {
          if (typeof frame.sessionId === "string") {
            sessionID = frame.sessionId;
            realSessionId = frame.sessionId;
          }
          if (typeof frame.finalText === "string") finalText = frame.finalText;
          if (typeof frame.error === "string") resultError = frame.error;
          if (typeof frame.subtype === "string") subtype = frame.subtype;
          // Some cmd versions report aggregate usage only on the terminal result frame when model_request_end lacked cost
          if (frame.usage && turns === 0) {
            const u = frame.usage as Record<string, unknown>;
            usage.inputTokens += Number(u.inputTokens ?? 0);
            usage.outputTokens += Number(u.outputTokens ?? 0);
            usage.cacheRead += Number(u.cacheReadTokens ?? 0);
            usage.cacheWrite += Number(u.cacheWriteTokens ?? 0);
          }
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBuf += chunk;
        let idx: number;
        while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          handleLine(line);
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrBuf = (stderrBuf + chunk).slice(-32_768);
      });

      const done = (code: number | null, err?: Error) => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener("abort", onStop);
        interrupt?.removeEventListener("abort", onInterrupt);
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        if (!hadCmdDir) rmSync(join(opts.directory, ".commandcode"), { recursive: true, force: true });

        const cleanText = redact(finalText);
        if (abortedByInterrupt && !abortedBySignal) {
          return resolveRun({ text: cleanText, interrupted: true });
        }
        if (abortedBySignal) {
          return resolveRun({ text: cleanText, error: "aborted" });
        }
        if (err) {
          return resolveRun({ text: cleanText, error: redact(err.message) });
        }
        const exitCode = code ?? 1;
        if (exitCode === 5) {
          const msg = redact(resultError || stderrBuf.trim() || "Command Code usage limit reached");
          const limit: Limit = { model: modelName(target), reason: "rate_limit", message: msg, next: Date.now() + 5 * 60_000 };
          return resolveRun({ text: cleanText, limit });
        }
        if (exitCode === 3) {
          return resolveRun({ text: cleanText, error: redact(resultError || "Command Code authentication failed; run `cmd login`"), httpStatus: 401 });
        }
        if (exitCode === 10) {
          return resolveRun({ text: cleanText, error: redact(resultError || "Insufficient Command Code credits"), httpStatus: 402 });
        }
        if (exitCode === 6 || exitCode === 7 || exitCode === 9) {
          const fallbackMsg = exitCode === 9 ? "Command Code returned empty response (no response)" : `Command Code transient error (exit ${exitCode})`;
          return resolveRun({ text: cleanText, error: redact(resultError || stderrBuf.trim() || fallbackMsg), httpStatus: exitCode === 6 ? 502 : 503 });
        }
        if (exitCode !== 0 || subtype === "error") {
          return resolveRun({ text: cleanText, error: redact(resultError || stderrBuf.trim() || `cmd exited with code ${exitCode}`) });
        }
        resolveRun({ text: cleanText });
      };

      child.on("error", (err) => done(1, err));
      child.on("close", (code) => done(code));
    });
  }

  async function rotate(): Promise<boolean> {
    realSessionId = undefined;
    promptCount = 0;
    return true;
  }

  function totals(): SessionTotals {
    return { sessionID, turns, calls, usage: { ...usage }, rejections: [...rejections], spend: { ...spend } };
  }

  return { get sessionID() { return sessionID; }, run, rotate, totals };
}

/** One-shot `cmd` CLI run (used for `cheapag login` / `provider` live checks). */
export async function runCmdCliSession(opts: Parameters<typeof openCmdCliSession>[0] & { prompt: string }): Promise<SessionResult> {
  const session = await openCmdCliSession(opts);
  const result = await session.run(opts.prompt);
  return { ...session.totals(), ...result };
}
