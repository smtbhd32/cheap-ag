#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const scenarioFile = process.env.FAKE_CMD_SCENARIO_FILE;
const scenario = scenarioFile ? JSON.parse(readFileSync(scenarioFile, "utf8")) : {};
const logFile = process.env.FAKE_CMD_LOG_FILE;

function recordCall(info) {
  if (logFile) {
    appendFileSync(logFile, JSON.stringify({ args, cwd: process.cwd(), ...info }) + "\n");
  }
}

if (args.includes("--version")) {
  recordCall({ cmd: "version" });
  console.log(scenario.version || "1.96.1");
  process.exit(0);
}

if (args.includes("status") && args.includes("--json")) {
  recordCall({ cmd: "status" });
  if (scenario.authError) {
    console.error('Error: Authentication failed. Please run "cmd login" first.');
    process.exit(3);
  }
  console.log(
    JSON.stringify({
      authenticated: scenario.authenticated !== false,
      version: scenario.version || "1.96.1",
      user: scenario.user || "test-user",
      model: scenario.defaultModel || "deepseek/deepseek-v4.1-flash",
      context_window: 1000000,
    })
  );
  process.exit(0);
}

if (args.includes("--list-models")) {
  recordCall({ cmd: "list-models" });
  console.log(`Available models  ·  3 models

Open Source

deepseek/deepseek-v4.1-flash                                 V4.1 hybrid-attention reasoning with vision (default)
qwen/qwen3.7-plus                                            agentic coding & reasoning
recursive/flint-v1.1:free                                    FREE open-weight MoE coding model

Pass the full id, or just the short name after the last "/":
cmd --model deepseek/deepseek-v4.1-flash
`);
  process.exit(0);
}

// Print mode (-p)
const pIdx = args.indexOf("-p");
const prompt = pIdx !== -1 ? args[pIdx + 1] : "";
const mIdx = args.indexOf("-m");
const model = mIdx !== -1 ? args[mIdx + 1] : "deepseek/deepseek-v4.1-flash";
const hasYolo = args.includes("--yolo") || args.includes("--dangerously-skip-permissions");
const rIdx = args.indexOf("--resume");
const resumeId = rIdx !== -1 ? args[rIdx + 1] : null;

const sessionId = resumeId || scenario.sessionId || `sess-${Date.now().toString(36)}`;
recordCall({ cmd: "print", prompt, model, hasYolo, resumeId, sessionId });

function emitEvent(ev) {
  process.stdout.write(JSON.stringify({ type: "event", event: ev }) + "\n");
}

function emitResult(subtype, finalText, error) {
  process.stdout.write(
    JSON.stringify({
      type: "result",
      subtype,
      sessionId,
      stopReason: subtype === "success" ? "end_turn" : subtype,
      usage: { inputTokens: 120, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 25,
      finalText: finalText || "",
      ...(error ? { error } : {}),
    }) + "\n"
  );
}

async function run() {
  emitEvent({ type: "run_start", sessionId });
  emitEvent({ type: "turn_start", turnNumber: 1 });

  if (scenario.sleepMs) {
    await new Promise((r) => setTimeout(r, scenario.sleepMs));
  }

  if (scenario.exitCode && scenario.exitCode !== 0) {
    const code = scenario.exitCode;
    const subtype = code === 8 ? "max_turns" : "error";
    const errMsg = scenario.errorMessage || `Simulated failure exit ${code}`;
    if (code !== 8) console.error(errMsg);
    emitResult(subtype, scenario.finalText || "", code === 8 ? undefined : errMsg);
    process.exit(code);
  }

  // Respect read-only mode (simulate createPrintPermissionGateMod)
  if (scenario.attemptWriteInReadOnly && !hasYolo) {
    emitEvent({
      type: "tool_queued",
      toolCallId: "tc_1",
      toolName: "write_file",
      input: { file_path: "blocked.txt", content: "x" },
    });
    emitEvent({
      type: "tool_hook_blocked",
      toolCallId: "tc_1",
      toolName: "write_file",
      hookOutput: 'Error: Tool "write_file" requires permissions. Use --yolo to enable writes.',
    });
    emitResult("success", "Write tool blocked in read-only mode as expected.");
    process.exit(0);
  }

  // Perform scripted file actions when enabled
  const actions =
    resumeId && Array.isArray(scenario.onResumeWrites)
      ? scenario.onResumeWrites
      : Array.isArray(scenario.writes)
        ? scenario.writes
        : [];

  for (const w of actions) {
    if (!hasYolo) {
      emitEvent({
        type: "tool_hook_blocked",
        toolCallId: "tc_block",
        toolName: "write_file",
        hookOutput: "Blocked in read-only mode",
      });
      continue;
    }
    const target = join(process.cwd(), w.path);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, w.content, "utf8");
    emitEvent({
      type: "tool_queued",
      toolCallId: `tc_${w.path}`,
      toolName: "write_file",
      input: { file_path: target },
    });
  }

  const reply = resumeId && scenario.resumeText ? scenario.resumeText : scenario.finalText || "Task completed.";
  emitEvent({
    type: "run_end",
    result: { finalText: reply, stopReason: "end_turn", turnCount: 1, usage: { inputTokens: 120, outputTokens: 25 } },
  });
  emitResult("success", reply);
  process.exit(0);
}

run();
