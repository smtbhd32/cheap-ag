import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { autoAllowConfigured, autoGuardConfigured, loadConfig, userConfigFile } from "./config.js";
import { projectRoot } from "./workspace.js";

const USAGE = "usage: cheapag hook [on | off]";
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "apply_patch", "Bash"]);
const AGY_EDIT_TOOLS = new Set(["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "run_command"]);
// Bash forms that write a file: redirects and heredocs into a path, in-place sed/perl, tee, cp/mv targets, and
// python/node one-liners that open files for writing. The benchmark showed Claude writing whole files this way.
const BASH_WRITES = [
  /(?:^|[^<>])>{1,2}\s*(?!&)["']?(?<path>[^\s"'|;&]+)/g,
  /\btee\s+(?:-a\s+)?["']?(?<path>[^\s"'|;&]+)/g,
  /\b(?:cp|mv)\s+(?:-\S+\s+)*\S+\s+["']?(?<path>[^\s"'|;&]+)/g,
];
// in-place edits name their files after the script, so they are denied as a whole (plan files are never edited this way)
const BASH_INPLACE = /\b(?:sed|perl)\s+(?:-[a-zA-Z]*i|--in-place)\b/;
const BASH_CODE_WRITES = /\b(?:python3?|node)\s+-[ce]\b[\s\S]*(?:open\([^)]*["'][wa]|writeFile|writeFileSync|\.write_text)/;
// the plugin's server and a `cheapag login` registration give the tool different prefixes, so name both
const REDIRECT = "write a plan step and use the cheapag server's delegate tool (mcp__plugin_cheapag_cheapag__delegate, or mcp__cheapag__delegate) instead.";
const CHEAPAG_TOOL = /^(?:mcp__(?:plugin_cheapag_)?cheapag__|mcp_.*cheapag_)/;
// a job block's first word means the worker did not finish the step (the server's FAIL/PARTIAL/TIMEOUT)
const NOT_DONE = /^(?:FAIL|PARTIAL|TIMEOUT) j\w+ /;
// an OK whose checks passed in the worker's worktree (ticket 30: re-running them caught nothing)
const OK_PASSED = /^OK j\w+ step=\S+ .*\btests=pass\b/m;
// a command permission block (ticket 69) is the user's decision, so reply waits for AskUserQuestion like take-over "ask"
const PERMISSION_BLOCK = /^BLOCKED (\S+) step=\S+ permission\b/m;
const PERMISSION_REPLY = "This job is asking for a command permission: ask the user with AskUserQuestion first, then reply with their answer.";
// shortcut: the usual runners only; add the repo's test_cmd if Claude re-runs tests through a custom script
const TEST_CMD = /swebench-test\.sh|\bpytest\b|runtests\.py|bin\/test\b|\b(?:npm|pnpm|yarn|bun) (?:run )?test\b|node --test|\btox\b|\bvitest\b|\bjest\b|\bgo test\b|\bcargo test\b|\b(?:mvn|gradle|gradlew) test\b|\brspec\b|\bphpunit\b|-m unittest\b|\bmake test\b/;
// sonnet take-over: reads are how the subagent (or Claude) inspects the worker's diff before handing it over
const READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "read_file", "view_file", "view_file_outline", "view_code_item", "grep_search", "find_by_name", "list_dir", "read_terminal", "command_status"]);
// asking the user and loading a tool are free in both take-over modes (ticket 51)
const ASK_TOOLS = new Set(["AskUserQuestion", "ToolSearch", "ask_question"]);
// the desktop app's own tools, e.g. mcp__ccd_turn__wrap_up, are the user's session, not the repo
const DESKTOP_TOOL = "mcp__ccd_";
// edits outside the repo cannot touch the worker's worktree, so the taker may make them (the Sonnet branch only)
const OUTSIDE_EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content"]);
const READ_PARTS = ["git diff", "git log", "git show", "git status", "cat", "head", "tail", "ls", "grep", "rg", "wc", "find", "pwd", "echo"];

/** Presence of `.cheapag/hook.json` (unless `{"on": false}`) turns the guard on; user `auto_guard: true` flips default to on. */
const flag = (root: string) => join(root, ".cheapag", "hook.json");
function guardEnabled(root: string): boolean {
  const f = flag(root);
  if (existsSync(f)) {
    try {
      const parsed = JSON.parse(readFileSync(f, "utf8")) as { on?: unknown };
      return parsed.on !== false;
    } catch {
      return true;
    }
  }
  return autoGuardConfigured();
}

/**
 * `cheapag hook [on|off]`: the user-only `/cheapag:hook` toggles the edit guard for the current repo; no argument
 * shows its state. `cheapag hook guard` is the plugin's PreToolUse hook (spec E6); `cheapag hook result` its PostToolUse
 * hook on cheapag's own tools, which starts the take-over budget (ticket 29).
 */
export function hook(args: string[]): number | Promise<number> {
  if (args.length === 1 && args[0] === "guard") return guard();
  if (args.length === 1 && args[0] === "context") return context();
  if (args.length === 2 && args[0] === "context" && (args[1] === "codex" || args[1] === "agy")) return context(args[1]);
  if (args.length === 1 && args[0] === "result") return result();
  const out = (line: string) => process.stdout.write(line + "\n");
  if (args.length > 1 || (args.length && args[0] !== "on" && args[0] !== "off")) {
    out(`✗ ${USAGE}`);
    return 1;
  }
  let root: string;
  try {
    root = projectRoot(process.cwd());
  } catch (err) {
    out(`✗ ${(err as Error).message}`);
    return 1;
  }
  if (args[0] === "on") {
    mkdirSync(join(root, ".cheapag"), { recursive: true });
    writeFileSync(flag(root), JSON.stringify({ on: true }) + "\n");
  } else if (args[0] === "off") {
    if (autoGuardConfigured()) {
      mkdirSync(join(root, ".cheapag"), { recursive: true });
      writeFileSync(flag(root), JSON.stringify({ on: false }) + "\n");
    } else rmSync(flag(root), { force: true });
  }
  let lines: number | string;
  try {
    lines = loadConfig(root).guard_lines;
  } catch (err) {
    lines = `? (${(err as Error).message})`;
  }
  out(guardEnabled(root)
    ? `✓ edit guard on for ${root}: an edit over ${lines} changed lines, a 3rd edit to one file in a turn, or a Bash command writing a file is denied with a pointer to delegate (.plan/ is exempt). CHEAPAG_ALLOW_EDITS=1 bypasses it.`
    : `✓ edit guard off for ${root}: Claude's edits are not limited.`);
  return 0;
}

/**
 * The plugin's SessionStart hook: one line pointing at delegate. The rules live in the server instructions only, since
 * this context lands after Claude Code's cache breakpoint and is rewritten every session (ticket 24.2).
 */
export const SESSION_CONTEXT = `Cheap Agent is connected: send every code change to its delegate tool (task: "<what to change, which files, how to check>"); its server instructions have the rules.`;

const { version: INSTALLED } = createRequire(import.meta.url)("../package.json") as { version: string };
const UPDATE_URL = "https://registry.npmjs.org/cheap-agent/latest";
// once a day is enough for a notice the user cannot act on mid-session (Claude Code's own check is the same shape)
const DAY_MS = 24 * 60 * 60 * 1000;
const updateCacheFile = () => join(dirname(userConfigFile()), "update-check.json");
type UpdateCache = { checked?: number; latest?: string };

/** True when stdin or PLUGIN_ROOT comes from Google Antigravity's camelCase hook runtime. */
function isAgyPayload(raw: unknown): boolean {
  if (process.env.PLUGIN_ROOT && /[\\/]\.gemini[\\/]/.test(process.env.PLUGIN_ROOT)) return true;
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return r.hookEventName !== undefined || r.conversationId !== undefined || r.toolCall !== undefined || r.transcriptPath !== undefined;
}

/**
 * Codex sets PLUGIN_ROOT for plugin hook commands (Claude Code sets only CLAUDE_PLUGIN_ROOT), and its hook stdin has a
 * transcript_path under a `.codex` directory; either signal means the shared hooks file is running under Codex.
 */
function codexHost(raw?: unknown): boolean {
  if (isAgyPayload(raw)) return false;
  if (process.env.PLUGIN_ROOT) return true;
  if (!raw || typeof raw !== "object") return false;
  const tp = (raw as { transcript_path?: unknown }).transcript_path;
  return typeof tp === "string" && /[\\/]\.codex[\\/]/.test(tp);
}

/**
 * The SessionStart output: a short delegate pointer for Claude/Antigravity, or full Codex server instructions for Codex
 * (which never sees MCP `instructions`), plus an update notice when a new minor or major version is out.
 */
async function context(host?: "claude" | "codex" | "agy"): Promise<number> {
  let stdinJson: unknown;
  if (!process.stdin.isTTY) {
    try {
      const raw = readFileSync(0, "utf8").trim();
      if (raw) stdinJson = JSON.parse(raw);
    } catch {
      stdinJson = undefined;
    }
  }
  const target = host ?? (isAgyPayload(stdinJson) ? "agy" : codexHost(stdinJson) ? "codex" : "claude");
  const latest = await newerVersion();
  if (target === "agy") {
    const r = (stdinJson && typeof stdinJson === "object" ? stdinJson : {}) as { cwd?: unknown; workspacePaths?: unknown };
    const agyCwd = typeof r.cwd === "string" ? r.cwd : Array.isArray(r.workspacePaths) && typeof r.workspacePaths[0] === "string" ? r.workspacePaths[0] : undefined;
    let gitRoot: string | undefined;
    if (agyCwd) {
      try { gitRoot = projectRoot(agyCwd); } catch {}
    }
    const rootHint = gitRoot
      ? ` Always pass root=${JSON.stringify(gitRoot)} to delegate, research, jobs, reply, and land.`
      : agyCwd
      ? ` Always pass root="<absolute path to target git repo>" (workspace ${agyCwd} is not inside a git repo).`
      : "";
    const autoHint = autoAllowConfigured() ? " Auto-allow is enabled; call delegate or research directly without asking for allow." : "";
    const notice = latest && ` Cheap Agent ${latest} is available (you have ${INSTALLED}). Update: npx cheap-agent@latest`;
    const msg = `${SESSION_CONTEXT}${rootHint}${autoHint}${notice ?? ""}`;
    process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: msg } }] }) + "\n");
    return 0;
  }
  // The terminal notice is yellow, except in the desktop app, which renders no colours; there the sentence Claude
  // reads in additionalContext is what surfaces the update.
  const systemMessage = latest && colour(`Cheap Agent ${latest} is available (you have ${INSTALLED}). Update: npx cheap-agent@latest`);
  // imported lazily so the guard and result hooks never load the MCP server
  const base = target === "codex" ? (await import("./server.js")).hostInstructions("codex", process.cwd()) : SESSION_CONTEXT;
  const additionalContext = latest
    ? `${base} Cheap Agent ${latest} is available (the user has ${INSTALLED}): at the start of your first reply, tell the user in one line to update with \`npx cheap-agent@latest\`.`
    : base;
  process.stdout.write(JSON.stringify({
    ...(systemMessage && { systemMessage }),
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext },
  }) + "\n");
  return 0;
}

/** Wraps the notice in yellow, except in the desktop app, which does not render terminal colours. */
const colour = (text: string) => (process.env.CLAUDE_CODE_ENTRYPOINT === "claude-desktop" ? text : `\x1b[33m${text}\x1b[39m`);

/** The newer version to announce, or undefined when the installed version is current (or the check is opted out). */
async function newerVersion(): Promise<string | undefined> {
  if (process.env.CHEAPAG_NO_UPDATE_CHECK === "1") return;
  const latest = await latestVersion();
  if (!latest || !majorOrMinorNewer(latest, INSTALLED)) return;
  return latest;
}

/**
 * The registry's latest version, cached next to the user config for a day. A fresh cache is used as-is with no network
 * call; a stale one is refreshed with a 1.5 s timeout, and any failure still writes the new `checked` time (with the
 * old latest) so an offline machine does not retry on every session.
 */
async function latestVersion(): Promise<string | undefined> {
  const file = updateCacheFile();
  let cache: UpdateCache = {};
  try {
    cache = JSON.parse(readFileSync(file, "utf8")) as UpdateCache;
  } catch {
    // no usable cache: check now
  }
  if (typeof cache.checked === "number" && Date.now() - cache.checked < DAY_MS) return cache.latest || undefined;
  let latest = cache.latest || undefined;
  try {
    const res = await fetch(UPDATE_URL, { signal: AbortSignal.timeout(1500) });
    const body = (await res.json()) as { version?: unknown };
    if (typeof body.version === "string") latest = body.version;
  } catch {
    // offline, slow or malformed: keep the old latest (or none)
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ checked: Date.now(), latest: latest ?? "" }));
  } catch {
    // the notice must never break the session
  }
  return latest;
}

/** True when `release` is a newer major or minor than `installed`; a patch-only bump is ignored, as is any non x.y.z. */
function majorOrMinorNewer(release: string, installed: string): boolean {
  const [a, b] = [nums(release), nums(installed)];
  if (!a || !b) return false;
  return a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
}

/** A version as numbers, only when it is exactly x.y.z; anything else (a tag, a range) is ignored. */
function nums(v: string): readonly [number, number, number] | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** Stores the latest MCP tool result in `agy` mode so Antigravity PostToolUse can update takeover state cleanly. */
export function recordAgyResult(root: string, textOut: string) {
  try {
    mkdirSync(join(root, ".cheapag", "hook"), { recursive: true });
    writeFileSync(join(root, ".cheapag", "hook", "agy-last.json"), JSON.stringify({ at: Date.now(), text: textOut }));
  } catch {
    // best effort: never block tool return
  }
}

function normalizeAgyTool(rawName: string, rawArgs: Record<string, unknown>): { tool_name: string; tool_input: Record<string, unknown> } {
  if (rawName === "call_mcp_tool") {
    const innerName = String(rawArgs.ToolName ?? rawArgs.toolName ?? rawArgs.name ?? "");
    let parsed: Record<string, unknown> = {};
    const innerArgs = rawArgs.Arguments ?? rawArgs.arguments;
    if (typeof innerArgs === "string") {
      try { parsed = JSON.parse(innerArgs) as Record<string, unknown>; } catch {}
    } else if (innerArgs && typeof innerArgs === "object") parsed = innerArgs as Record<string, unknown>;
    return { tool_name: innerName, tool_input: parsed };
  }
  if (rawName === "run_command") {
    return { tool_name: "Bash", tool_input: { ...rawArgs, command: rawArgs.CommandLine ?? rawArgs.command } };
  }
  if (rawName === "write_file" || rawName === "write_to_file") {
    return {
      tool_name: "Write",
      tool_input: { ...rawArgs, file_path: rawArgs.Path ?? rawArgs.TargetFile ?? rawArgs.file_path ?? rawArgs.path, content: rawArgs.Content ?? rawArgs.CodeContent ?? rawArgs.content },
    };
  }
  if (rawName === "edit_file") {
    const filePath = rawArgs.Path ?? rawArgs.file_path ?? rawArgs.path;
    if (Array.isArray(rawArgs.Edits)) {
      const edits = rawArgs.Edits.map((e: any) => ({ old_string: e?.Target ?? e?.old_string ?? "", new_string: e?.Replacement ?? e?.new_string ?? "" }));
      return { tool_name: "MultiEdit", tool_input: { ...rawArgs, file_path: filePath, edits } };
    }
    return { tool_name: "Edit", tool_input: { ...rawArgs, file_path: filePath, old_string: rawArgs.Target ?? rawArgs.old_string ?? "", new_string: rawArgs.Replacement ?? rawArgs.new_string ?? "" } };
  }
  if (rawName === "replace_file_content") {
    return {
      tool_name: "Edit",
      tool_input: { ...rawArgs, file_path: rawArgs.TargetFile ?? rawArgs.file_path ?? rawArgs.path, old_string: rawArgs.TargetContent ?? rawArgs.old_string ?? "", new_string: rawArgs.ReplacementContent ?? rawArgs.new_string ?? "" },
    };
  }
  if (rawName === "multi_replace_file_content") {
    const chunks = Array.isArray(rawArgs.ReplacementChunks) ? rawArgs.ReplacementChunks : [];
    const edits = chunks.map((c: any) => ({ old_string: c?.TargetContent ?? "", new_string: c?.ReplacementContent ?? "" }));
    return { tool_name: "MultiEdit", tool_input: { ...rawArgs, file_path: rawArgs.TargetFile ?? rawArgs.file_path ?? rawArgs.path, edits } };
  }
  const filePath = rawArgs.Path ?? rawArgs.TargetFile ?? rawArgs.file_path ?? rawArgs.path;
  return { tool_name: rawName, tool_input: { ...rawArgs, ...(filePath !== undefined && { file_path: filePath }) } };
}

function normalizeHookInput(raw: unknown): Input {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  if (!isAgyPayload(raw)) return r as Input;
  const cwd = typeof r.cwd === "string" ? r.cwd : Array.isArray(r.workspacePaths) && typeof r.workspacePaths[0] === "string" ? r.workspacePaths[0] : undefined;
  const session_id = typeof r.session_id === "string" ? r.session_id : typeof r.conversationId === "string" ? r.conversationId : undefined;
  const prompt_id = typeof r.prompt_id === "string" ? r.prompt_id : session_id ? `${session_id}:${String(r.lastUserInput ?? "")}` : undefined;
  const tc = (r.toolCall && typeof r.toolCall === "object" ? r.toolCall : {}) as { name?: unknown; args?: unknown };
  const rawName = typeof tc.name === "string" ? tc.name : typeof r.tool_name === "string" ? r.tool_name : "";
  const rawArgs = (tc.args && typeof tc.args === "object" ? tc.args : r.tool_input && typeof r.tool_input === "object" ? r.tool_input : {}) as Record<string, unknown>;
  const mapped = rawName ? normalizeAgyTool(rawName, rawArgs) : { tool_name: typeof r.tool_name === "string" ? r.tool_name : undefined, tool_input: rawArgs };
  return {
    agy: true,
    session_id,
    prompt_id,
    agent_id: typeof r.agent_id === "string" ? r.agent_id : undefined,
    cwd,
    tool_name: mapped.tool_name,
    tool_input: mapped.tool_input,
    tool_response: r.tool_response ?? r.result,
  };
}

/**
 * Reads PreToolUse JSON on stdin; emits a deny decision or nothing (Claude/Codex) / `{}` (Antigravity).
 * Any error allows: a broken guard must never block editing.
 */
function guard(): number {
  let agy = false;
  try {
    const raw = JSON.parse(readFileSync(0, "utf8"));
    const input = normalizeHookInput(raw);
    agy = Boolean(input.agy);
    const reason = budget(input) ?? check(input);
    if (reason) {
      process.stdout.write(JSON.stringify(
        agy ? { decision: "deny", reason } : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } },
      ) + "\n");
      return 0;
    }
  } catch {
    // allow
  }
  if (agy) process.stdout.write("{}\n");
  return 0;
}

// agent_id is set only on a subagent's calls (seen live on Claude Code 2.1.285); the prompt rules never count or deny them
type Input = { agy?: boolean; session_id?: string; prompt_id?: string; agent_id?: string; cwd?: string; tool_name?: string; tool_input?: Record<string, unknown>; tool_response?: unknown };
/** What this user prompt's cheapag results were: the worker did not finish a step (and Claude's calls since), or an OK passed its checks. */
type PromptState = { prompt: string; calls: number; notDone?: boolean; okPassed?: boolean; permission?: string };

/** Per-session state; the repo-wide marker lets the plugin's shell test skip node until a cheapag result was ever seen. */
const stateFile = (root: string, session: string) => join(root, ".cheapag", "hook", `${session.replace(/[^\w-]/g, "_")}.takeover.json`);
const marker = (root: string) => join(root, ".cheapag", "hook", "takeover");

/**
 * The prompt rules (tickets 29, 30, 51), for the main loop only:
 * - after a FAIL, PARTIAL or TIMEOUT, takeover "ask" (the default) allows only reads, one AskUserQuestion, tool loading
 *   and the desktop app's tools; "sonnet" leaves the Agent tool (to hand the step to a Sonnet subagent), reads, the same
 *   asking/loading tools and cheapag's tools; "self" denies the call after limits.takeover_calls (resolved take-overs
 *   used at most 13).
 * - after an OK whose checks passed, re-running tests is denied: unverified OKs were as correct as verified ones.
 * A new user prompt clears both. cheapag's own tools and a subagent's calls are never counted or denied.
 */
function budget(input: Input): string | undefined {
  if (!input.session_id || !input.prompt_id || input.agent_id || typeof input.cwd !== "string") return;
  const root = projectRoot(input.cwd);
  const file = stateFile(root, input.session_id);
  let state: PromptState;
  try {
    state = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return; // no cheapag result in this session yet
  }
  if (state.prompt !== input.prompt_id) return; // a new user prompt starts fresh
  const tool = input.tool_name ?? "";
  if (state.permission && (tool === "AskUserQuestion" || tool === "ask_question")) {
    // the user is being asked: whatever they pick is theirs, and the reply that follows may go through
    state = { ...state, permission: undefined };
    writeFileSync(file, JSON.stringify(state satisfies PromptState));
  } else if (state.permission && CHEAPAG_TOOL.test(tool) && tool.endsWith("__reply")) {
    const job = input.tool_input?.job;
    if (typeof job !== "string" || job === state.permission) return PERMISSION_REPLY;
  }
  if (CHEAPAG_TOOL.test(tool)) return;
  const config = loadConfig(root);
  if (state.notDone && config.takeover === "ask") {
    if (input.tool_name === "AskUserQuestion" || input.tool_name === "ask_question") {
      // the user is being asked: whatever they pick is theirs
      writeFileSync(file, JSON.stringify({ ...state, notDone: undefined } satisfies PromptState));
      return;
    }
    if (ASK_TOOLS.has(input.tool_name ?? "") || (input.tool_name ?? "").startsWith(DESKTOP_TOOL)) return;
    if (READ_TOOLS.has(input.tool_name ?? "")) return;
    if (OUTSIDE_EDITS.has(input.tool_name ?? "") && outside(root, input.cwd, input.tool_input)) return;
    const command = input.tool_input?.command;
    if (input.tool_name === "Bash" && typeof command === "string" && readOnly(command)) return;
    return input.agy
      ? "The worker did not finish this step: ask the user first (continue yourself, retry the worker on another model, or stop), then do what they pick."
      : "The worker did not finish this step: ask the user first (continue with Claude, retry the worker on another model, or stop) with one question, then do what they pick.";
  }
  if (state.notDone && config.takeover === "sonnet" && !input.agy) {
    if (input.tool_name === "Agent" || input.tool_name === "Task") {
      // the hand-off is happening: one per FAIL, so the guard is off once the taker takes over
      writeFileSync(file, JSON.stringify({ ...state, notDone: undefined } satisfies PromptState));
      return;
    }
    if (ASK_TOOLS.has(input.tool_name ?? "") || (input.tool_name ?? "").startsWith(DESKTOP_TOOL)) return;
    if (READ_TOOLS.has(input.tool_name ?? "")) return;
    if (OUTSIDE_EDITS.has(input.tool_name ?? "") && outside(root, input.cwd, input.tool_input)) return;
    const command = input.tool_input?.command;
    if (input.tool_name === "Bash" && typeof command === "string" && readOnly(command)) return;
    return `The worker did not finish this step: hand it to your Agent tool with model: sonnet (the task, the user's words, the block's found:, test=, error: and worktree) instead of doing it yourself, then report its answer. The user can set takeover: "self" in cheapag.json.`;
  }
  if (state.notDone) {
    const limit = config.limits.takeover_calls;
    if (!limit) return;
    if (state.calls >= limit) return `Take-over budget spent (${limit} tool calls after a cheapag FAIL or PARTIAL): stop now and tell the user what is fixed, what is left and the failing test. The user can raise limits.takeover_calls in cheapag.json.`;
    writeFileSync(file, JSON.stringify({ ...state, calls: state.calls + 1 }));
    return;
  }
  const command = input.tool_input?.command;
  if (state.okPassed && input.tool_name === "Bash" && typeof command === "string" && TEST_CMD.test(command)) {
    return "An OK is done: its checks already passed in the worker's worktree, so don't re-run tests. Report the result, or delegate the next step.";
  }
}

/** Reads PostToolUse JSON for a cheapag tool and records what its result means for this prompt. Never blocks. */
function result(): number {
  let agy = false;
  try {
    const raw = JSON.parse(readFileSync(0, "utf8"));
    const input = normalizeHookInput(raw);
    agy = Boolean(input.agy);
    if (!input.session_id || !input.prompt_id || input.agent_id || typeof input.cwd !== "string") {
      if (agy) process.stdout.write("{}\n");
      return 0;
    }
    const root = projectRoot(input.cwd);
    let out = text(input.tool_response);
    if (!out && agy) {
      try {
        const last = JSON.parse(readFileSync(join(root, ".cheapag", "hook", "agy-last.json"), "utf8")) as { at?: number; text?: string };
        if (typeof last.text === "string" && typeof last.at === "number" && Date.now() - last.at < 60_000) out = last.text;
      } catch {}
    }
    const notDone = didNotFinish(out), okPassed = OK_PASSED.test(out);
    // the worker's own `land applied` finished the block: drop the take-over even when the check never ran
    const cleared = /^OK j\w+ (applied|discarded)\b/m.test(out);
    // a command permission block: Claude must ask the user before it may reply (ticket 69)
    const permission = PERMISSION_BLOCK.exec(out)?.[1];
    if (!notDone && !okPassed && !cleared && !permission) {
      if (agy) process.stdout.write("{}\n");
      return 0;
    }
    const file = stateFile(root, input.session_id);
    let state: PromptState = { prompt: input.prompt_id, calls: 0 };
    try {
      const saved: PromptState = JSON.parse(readFileSync(file, "utf8"));
      if (saved.prompt === input.prompt_id) state = saved; // a second failure in the same prompt keeps counting from the first
    } catch {
      // first cheapag result of the session
    }
    mkdirSync(join(root, ".cheapag", "hook"), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...state, ...(notDone && { notDone }), ...(okPassed && { okPassed }), ...(cleared && { notDone: undefined }), ...(permission && { permission }) } satisfies PromptState));
    // shortcut: the marker is never removed, so a repo that once had a cheapag result runs node on every tool call (~50 ms); drop it in `cheapag clean` if that shows
    writeFileSync(marker(root), "");
  } catch {
    // never block
  }
  if (agy) process.stdout.write("{}\n");
  return 0;
}

/** The text of a tool response: a string, MCP content blocks, or an object holding them. */
function text(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(text).join("\n");
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return typeof o.text === "string" ? o.text : text(o.content ?? "");
  }
  return "";
}

function check(input: Input): string | undefined {
  if (process.env.CHEAPAG_ALLOW_EDITS === "1" || (!EDIT_TOOLS.has(input.tool_name ?? "") && !AGY_EDIT_TOOLS.has(input.tool_name ?? ""))) return;
  const tool = input.tool_input ?? {};
  if (typeof input.cwd !== "string") return;
  if (input.tool_name === "Bash") return typeof tool.command === "string" ? bashCheck(input.cwd, tool.command) : undefined;
  if (input.tool_name === "apply_patch") return typeof tool.command === "string" ? patchCheck(input.cwd, tool.command, input) : undefined;
  if (typeof tool.file_path !== "string") return;
  const root = projectRoot(input.cwd);
  if (!guardEnabled(root)) return;
  const file = resolve(input.cwd, tool.file_path);
  if (isPlan(root, file)) return; // Claude must be able to write plans of any size
  const limit = loadConfig(root).guard_lines;
  const lines = changed(input.tool_name!, tool, file);
  const state = turnState(input, root);
  const reason = editRules(state?.turn.edits, tool.file_path, file, lines, limit);
  if (reason) return reason;
  if (state) saveTurn(root, state);
}

type Turn = { prompt: string; edits: Record<string, number> };

/**
 * A turn is one user prompt: Claude Code's prompt_id. Without it (older Claude Code) only the size rule applies, so
 * the turn is undefined and nothing is counted.
 */
function turnState(input: Input, root: string): { turn: Turn; file: string } | undefined {
  if (!input.prompt_id || !input.session_id) return;
  // shortcut: one small file per session, never pruned and not locked against parallel edits; prune in `cheapag clean` if they pile up
  const file = join(root, ".cheapag", "hook", `${input.session_id.replace(/[^\w-]/g, "_")}.json`);
  let turn: Turn = { prompt: input.prompt_id, edits: {} };
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved.prompt === input.prompt_id) turn = saved;
  } catch {
    // first edit of the session
  }
  return { turn, file };
}

function saveTurn(root: string, state: { turn: Turn; file: string }) {
  mkdirSync(join(root, ".cheapag", "hook"), { recursive: true });
  writeFileSync(state.file, JSON.stringify(state.turn));
}

/** The size rule, then the 2-edits-per-file-per-turn rule; a pass increments the file's count. */
function editRules(edits: Record<string, number> | undefined, name: string, file: string, lines: number, limit: number): string | undefined {
  if (lines > limit) return `Large edit (${lines} changed lines, over ${limit}): ${REDIRECT}`;
  if (!edits) return;
  if ((edits[file] ?? 0) >= 2) return `3rd edit to ${name} this turn: ${REDIRECT}`;
  edits[file] = (edits[file] ?? 0) + 1;
}

/** A Codex patch file section: `*** Update File:`, `*** Add File:` or `*** Delete File:`; other `***` lines end it. */
const PATCH_FILE = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/;

/** Codex's apply_patch text as one entry per file with the lines its hunks add and remove. Unknown text yields none. */
function patchEdits(patch: string): { path: string; lines: number }[] {
  const edits: { path: string; lines: number }[] = [];
  let current: { path: string; lines: number } | undefined;
  for (const line of patch.split("\n")) {
    const file = PATCH_FILE.exec(line);
    if (file) {
      current = { path: file[1].trim(), lines: 0 };
      edits.push(current);
    } else if (line.startsWith("*** ") && !line.startsWith("*** Move to:")) {
      current = undefined;
    } else if (current && (line.startsWith("+") || line.startsWith("-"))) {
      current.lines++;
    }
  }
  return edits;
}

/** Each file in a Codex patch goes through the Edit/Write rules; a malformed patch yields no files and is allowed. */
function patchCheck(cwd: string, patch: string, input: Input): string | undefined {
  const root = projectRoot(cwd);
  if (!guardEnabled(root)) return;
  const edits = patchEdits(patch);
  if (!edits.length) return;
  const limit = loadConfig(root).guard_lines;
  const state = turnState(input, root);
  // a denied patch is not applied, so none of its files count until every one of them passes
  const counts = state && { ...state.turn.edits };
  for (const edit of edits) {
    const file = resolve(cwd, edit.path);
    if (isPlan(root, file)) continue;
    const reason = editRules(counts, edit.path, file, edit.lines, limit);
    if (reason) return reason;
  }
  if (state && counts) {
    state.turn.edits = counts;
    saveTurn(root, state);
  }
}

/** Plans live in .plan/ and are how Claude delegates, so the guard never blocks them. */
const isPlan = (root: string, file: string) => file.startsWith(join(root, ".plan") + sep);

/** Sonnet take-over: Bash is read-only when no part writes or runs tests, and every `&&`/`;`/`|` part starts with a reader. */
function readOnly(command: string): boolean {
  if (command.includes(">")) return false;
  if (TEST_CMD.test(command) || BASH_INPLACE.test(command) || BASH_CODE_WRITES.test(command)) return false;
  if (BASH_WRITES.some((re) => command.match(re))) return false;
  const parts = command.split(/&&|\|\||;|\|/).map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(readPart);
}

/**
 * One `&&`/`;`/`|` part is a read when a reader still starts it once env prefixes and `cd` are dropped:
 * `X=1 git log` and `cd /repo` change no file, and `git -C <dir> diff` reads like `git diff`.
 */
function readPart(part: string): boolean {
  const p = stripGitOptions(part.replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, "")).trim();
  if (p === "cd" || p.startsWith("cd ") || p.startsWith("export ")) return true;
  return READ_PARTS.some((r) => p === r || p.startsWith(r + " "));
}

/** Drops git's directory/pager options (`-C <dir>`, `--no-pager`, `-c k=v`) so the verb starts the part. */
const stripGitOptions = (part: string) => part.replace(/^git\s+(?:(?:-C\s+\S+|--no-pager|-c\s+\S+)\s+)+/, "git ");

/** The first line says the worker did not finish, unless an env-kind FAIL could not run its check at all: nothing to take over. */
function didNotFinish(out: string): boolean {
  return out.split("\n").some((line) => NOT_DONE.test(line) && !(line.startsWith("FAIL ") && /\bcheck=env\b/.test(line)));
}

/** An edit path resolves outside the repo, so it cannot touch the worker's worktree. */
function outside(root: string, cwd: string, tool: Record<string, unknown> | undefined): boolean {
  const p = tool?.file_path ?? tool?.notebook_path;
  if (typeof p !== "string") return false;
  const abs = resolve(cwd, p);
  return abs !== root && !abs.startsWith(root + sep);
}

/** A Bash command is denied when it writes a file inside the repo (any size: the lines can't be counted), unless the file is a plan. */
function bashCheck(cwd: string, command: string): string | undefined {  const root = projectRoot(cwd);
  if (!guardEnabled(root)) return;
  const targets: string[] = [];
  for (const re of BASH_WRITES) for (const m of command.matchAll(re)) if (m.groups?.path) targets.push(m.groups.path);
  const inRepo = (p: string) => { const abs = resolve(cwd, p); return abs.startsWith(root + sep) && !isPlan(root, abs); };
  const written = targets.filter((p) => p !== "/dev/null" && inRepo(p));
  if (written.length) return `Bash writing ${written[0]}: ${REDIRECT}`;
  if (BASH_INPLACE.test(command)) return `Bash in-place edit (sed/perl -i): ${REDIRECT}`;
  if (BASH_CODE_WRITES.test(command)) return `Bash running code that writes files: ${REDIRECT}`;
}

/** Changed lines of an edit: the larger side once the lines both sides share at the start and end are dropped. */
function changed(name: string, tool: Record<string, unknown>, file: string) {
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  // shortcut: replace_all counts one occurrence; count matches in the file if guarded edits slip through that way
  if (name === "Edit") return diff(text(tool.old_string), text(tool.new_string));
  if (name === "MultiEdit") return (Array.isArray(tool.edits) ? tool.edits : []).reduce((n: number, e) => n + diff(text(e?.old_string), text(e?.new_string)), 0);
  return diff(existsSync(file) ? readFileSync(file, "utf8") : "", text(tool.content));
}

function diff(before: string, after: string) {
  const a = before.split("\n"), b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return Math.max(a.length - start - end, b.length - start - end);
}
