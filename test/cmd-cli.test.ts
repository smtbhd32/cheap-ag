import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, onTestFinished, test } from "vitest";
import { checkCmdCli, parseCmdModels } from "../src/cmd-cli.js";
import { detectProvider, usableProviders } from "../src/credentials.js";
import { callText, hermeticHome, serverEntry, slow, startServer, tempRepo } from "./harness.js";

const SAMPLE_LIST_MODELS = `Available models  ·  182 models

Open Source

deepseek/deepseek-v4-pro                                     hybrid-attention long-context reasoning
deepseek/deepseek-v4.1-flash                                 V4.1 hybrid-attention reasoning with vision (default)
qwen/qwen3.7-plus                                            agentic coding & reasoning at lower cost
z-ai/glm-5.3-flash                                           fast, affordable GLM coding with 1M context

Decision models

custom/decision-only                                         headless decision routing
`;

/** Builds an isolated fake `cmd` CLI script that simulates status, --list-models, and `-p --output-format json`. */
function makeFakeCmd(behavior: "edit" | "research" | "rate-limit" | "unauth" = "edit") {
  const dir = join(tmpdir(), `cheapag-fakecmd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  mkdirSync(dir, { recursive: true });
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "cmd");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const behavior = ${JSON.stringify(behavior)};

if (args.includes("status") && args.includes("--json")) {
  if (behavior === "unauth") {
    console.log(JSON.stringify({ authenticated: false, version: "1.96.1" }));
    process.exit(3);
  }
  console.log(JSON.stringify({ authenticated: true, version: "1.96.1", user: "testuser", model: "deepseek/deepseek-v4.1-flash" }));
  process.exit(0);
}
if (args.includes("--list-models")) {
  console.log(${JSON.stringify(SAMPLE_LIST_MODELS)});
  process.exit(0);
}
// -p mode
const logPath = process.env.FAKE_CMD_LOG;
if (logPath) fs.appendFileSync(logPath, JSON.stringify({ cwd: process.cwd(), args }) + "\\n");

// Simulate cmd creating .commandcode cache in cwd (which bridge must exclude/cleanup)
fs.mkdirSync(path.join(process.cwd(), ".commandcode"), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), ".commandcode", "state.json"), "{}");

if (behavior === "rate-limit") {
  console.log(JSON.stringify({ type: "event", event: { type: "turn_start", turnNumber: 1, sessionId: "sess-rl" } }));
  console.log(JSON.stringify({ type: "result", subtype: "error", sessionId: "sess-rl", error: "quota exceeded" }));
  process.exit(5);
}
if (behavior === "research") {
  console.log(JSON.stringify({ type: "event", event: { type: "turn_start", turnNumber: 1, sessionId: "sess-res" } }));
  console.log(JSON.stringify({ type: "event", event: { type: "tool_queued", toolCallId: "tc1", toolName: "read_file", input: { path: "src/app.ts" } } }));
  console.log(JSON.stringify({ type: "event", event: { type: "tool_execution_end", toolCallId: "tc1", toolName: "read_file", isError: false } }));
  console.log(JSON.stringify({ type: "event", event: { type: "model_request_end", usage: { inputTokens: 120, outputTokens: 45, costUsd: 0.001 } } }));
  const finalText = "Here is the answer:\\n\`\`\`cheapag-research\\nstatus: answer\\nconfidence: high\\nrefs: src/app.ts:1-2\\nanswer:\\ngreet returns hi at src/app.ts:1\\n\`\`\`";
  console.log(JSON.stringify({ type: "result", subtype: "success", sessionId: "sess-res", finalText }));
  process.exit(0);
}
// edit behavior: creates hello.txt
fs.writeFileSync(path.join(process.cwd(), "hello.txt"), "hello from cmd cli\\n");
console.log(JSON.stringify({ type: "event", event: { type: "turn_start", turnNumber: 1, sessionId: "sess-edit" } }));
console.log(JSON.stringify({ type: "event", event: { type: "tool_queued", toolCallId: "tc1", toolName: "write_file", input: { path: "hello.txt" } } }));
console.log(JSON.stringify({ type: "event", event: { type: "tool_execution_end", toolCallId: "tc1", toolName: "write_file", isError: false } }));
console.log(JSON.stringify({ type: "event", event: { type: "model_request_end", usage: { inputTokens: 200, outputTokens: 60, costUsd: 0.0005 } } }));
const finalText = "\`\`\`cheapag-result\\nsummary: wrote hello.txt\\nreview: hello.txt:1\\nrepro: n/a\\ndisagree: none\\n\`\`\`";
console.log(JSON.stringify({ type: "result", subtype: "success", sessionId: "sess-edit", finalText }));
process.exit(0);
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return { bin, log: join(dir, "invocations.jsonl") };
}

test("parseCmdModels parses Open Source models and skips Decision models section", () => {
  const models = parseCmdModels(SAMPLE_LIST_MODELS);
  expect(models.map((m) => m.id)).toEqual([
    "deepseek/deepseek-v4-pro",
    "deepseek/deepseek-v4.1-flash",
    "qwen/qwen3.7-plus",
    "z-ai/glm-5.3-flash",
  ]);
  expect(models[0].name).toContain("Open Source:");
});

test("credentials resolve commandcode via=cli when commandcode_cli=true without OpenCode auth.json", async () => {
  const { home, env } = hermeticHome();
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  const prevData = process.env.XDG_DATA_HOME;
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  process.env.XDG_DATA_HOME = env.XDG_DATA_HOME;
  try {
    expect(detectProvider()).toBeUndefined();
    mkdirSync(join(home, "config", "cheapag"), { recursive: true });
    writeFileSync(join(home, "config", "cheapag", "config.json"), JSON.stringify({ provider: "commandcode", commandcode_cli: true }));
    expect(usableProviders()).toContain("commandcode");
    expect(detectProvider()).toEqual({ provider: "commandcode", via: "cli" });
  } finally {
    process.env.XDG_CONFIG_HOME = prevCfg;
    process.env.XDG_DATA_HOME = prevData;
  }
});

test("agy server ping, delegate, research, and clean diff work via cmd CLI without OpenCode", async () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  mkdirSync(join(repo.dir, "src"), { recursive: true });
  writeFileSync(join(repo.dir, "src", "app.ts"), "export const greet = () => 'hi';\n");
  execFileSyncSafe(repo.dir);

  const fake = makeFakeCmd("edit");
  const server = await startServer({
    cwd: repo.dir,
    args: ["agy"],
    allow: [],
    env: { CHEAPAG_CMD_BIN: fake.bin, CHEAPAG_CMD_CLI: "1", FAKE_CMD_LOG: fake.log },
  });
  onTestFinished(server.close);

  const ping = await callText(server.client, "ping", { root: repo.dir });
  expect(ping).toMatch(/^OK cheapag \S+ cmd=1\.96\.1 provider=commandcode via=cli /);

  // delegate on agy defaults to wait=false -> wait via jobs
  const started = await callText(server.client, "delegate", {
    task: "create hello.txt containing hello from cmd cli",
    files: "hello.txt",
    done_when: "`test -f hello.txt` passes",
    root: repo.dir,
  });
  expect(started).toMatch(/^RUNNING (j\w+) /);
  const job = started.match(/^RUNNING (j\w+) /)![1];

  const settled = await callText(server.client, "jobs", { action: "wait", job, seconds: 15, root: repo.dir });
  expect(settled.split("\n")[0]).toMatch(new RegExp(`^OK ${job} .*tests=pass`));
  expect(readFileSync(join(repo.dir, "hello.txt"), "utf8")).toBe("hello from cmd cli\n");
  // .commandcode side-effect directory must never leak into landed checkout
  expect(existsSync(join(repo.dir, ".commandcode"))).toBe(false);
  // Recorded agy-last.json for PostToolUse takeover tracking
  expect(existsSync(join(repo.dir, ".cheapag", "hook", "agy-last.json"))).toBe(true);

  const logged = readFileSync(fake.log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(logged[0].args).toContain("--yolo");
  expect(logged[0].args).toContain("--no-auto-update");
  expect(logged[0].args).toContain("deepseek/deepseek-v4.1-flash");
}, slow(30_000));

test("research runs read-only without --yolo and maps tool calls + refs via cmd CLI", async () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  mkdirSync(join(repo.dir, "src"), { recursive: true });
  writeFileSync(join(repo.dir, "src", "app.ts"), "export const greet = () => 'hi';\n");
  execFileSyncSafe(repo.dir);

  const fake = makeFakeCmd("research");
  const server = await startServer({
    cwd: repo.dir,
    args: ["agy"],
    allow: [],
    env: { CHEAPAG_CMD_BIN: fake.bin, CHEAPAG_CMD_CLI: "1", FAKE_CMD_LOG: fake.log },
  });
  onTestFinished(server.close);

  const res = await callText(server.client, "research", { question: "What does greet return?", paths: "src/app.ts", root: repo.dir });
  expect(res.split("\n")[0]).toMatch(/^ANSWER r\w+ files_read=1 /);
  expect(res).toContain("src/app.ts:1");
  expect(res).toContain("greet returns hi");

  const logged = readFileSync(fake.log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(logged[0].args).not.toContain("--yolo");
}, slow(30_000));

test("checkCmdCli reports unauthenticated exit 3 and cheapag model --list works with CHEAPAG_CMD_CLI=1", async () => {
  const unauth = makeFakeCmd("unauth");
  const prev = process.env.CHEAPAG_CMD_BIN;
  process.env.CHEAPAG_CMD_BIN = unauth.bin;
  try {
    const status = await checkCmdCli();
    expect(status.installed).toBe(true);
    expect(status.authenticated).toBe(false);
  } finally {
    process.env.CHEAPAG_CMD_BIN = prev;
  }

  const fake = makeFakeCmd("edit");
  const { home, env } = hermeticHome();
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const r = await promisify(execFile)(process.execPath, [serverEntry, "model", "--list"], {
    env: { ...env, CHEAPAG_CMD_BIN: fake.bin, CHEAPAG_CMD_CLI: "1" },
    encoding: "utf8",
  });
  expect(r.stdout).toContain("Provider: Command Code");
  expect(r.stdout).toContain("deepseek/deepseek-v4.1-flash");
}, slow(30_000));

test("rate-limit exit 5 triggers BUDGET cleanly without falling back silently to another provider", async () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  writeFileSync(join(repo.dir, "a.txt"), "hi\n");
  execFileSyncSafe(repo.dir);

  const rl = makeFakeCmd("rate-limit");
  const server = await startServer({
    cwd: repo.dir,
    args: ["agy"],
    allow: [],
    env: { CHEAPAG_CMD_BIN: rl.bin, CHEAPAG_CMD_CLI: "1" },
  });
  onTestFinished(server.close);

  const started = await callText(server.client, "delegate", { task: "edit a.txt", root: repo.dir });
  const job = started.match(/^RUNNING (j\w+) /)![1];
  const settled = await callText(server.client, "jobs", { action: "wait", job, seconds: 15, root: repo.dir });
  expect(settled.split("\n")[0]).toMatch(new RegExp(`^BUDGET ${job} `));
  expect(settled).toContain("rate limit on every allowed model");
}, slow(30_000));

test("difficulty routing + exit 5 fallback + exit 9 no-response retry work end-to-end", async () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  writeFileSync(join(repo.dir, "item.txt"), "before\n");
  execFileSyncSafe(repo.dir);

  const dir = join(tmpdir(), `cheapag-fakecmd-fb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  mkdirSync(dir, { recursive: true });
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "cmd");
  const log = join(dir, "invocations.jsonl");
  const counterFile = join(dir, "count.txt");
  writeFileSync(counterFile, "0");
  // Invocation 1 (hard tier zai-org/glm-5.3): exit 5 rate limit
  // Invocation 2 (fallback qwen/qwen3.7-plus): exit 9 empty response -> triggers rotate() retry
  // Invocation 3 (same fallback qwen/qwen3.7-plus retry): succeeds & writes item.txt
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("status") && args.includes("--json")) {
  console.log(JSON.stringify({ authenticated: true, version: "1.96.1", user: "testuser" }));
  process.exit(0);
}
const n = Number(fs.readFileSync(${JSON.stringify(counterFile)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
const model = args[args.indexOf("-m") + 1];
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ n, model, resume: args.includes("--resume") }) + "\\n");
if (n === 1) {
  console.log(JSON.stringify({ type: "result", subtype: "error", error: "quota exceeded" }));
  process.exit(5);
}
if (n === 2) {
  console.log(JSON.stringify({ type: "result", subtype: "error", error: "empty" }));
  process.exit(9);
}
fs.writeFileSync(path.join(process.cwd(), "item.txt"), "after\\n");
console.log(JSON.stringify({ type: "event", event: { type: "turn_start", turnNumber: 1, sessionId: "s-ok" } }));
console.log(JSON.stringify({ type: "result", subtype: "success", sessionId: "s-ok", finalText: "\`\`\`cheapag-result\\nsummary: updated item.txt\\nrepro: n/a\\ndisagree: none\\n\`\`\`" }));
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);

  const server = await startServer({
    cwd: repo.dir,
    args: ["agy"],
    env: { CHEAPAG_CMD_BIN: bin, CHEAPAG_CMD_CLI: "1" },
  });
  onTestFinished(server.close);
  // Seed user config with complexity tiers + fallback before allow() so consent covers all allowed models
  mkdirSync(join(server.home, "config", "cheapag"), { recursive: true });
  writeFileSync(join(server.home, "config", "cheapag", "config.json"), JSON.stringify({
    provider: "commandcode",
    commandcode_cli: true,
    models: {
      implement: "commandcode/deepseek/deepseek-v4.1-flash",
      hard: "commandcode/zai-org/glm-5.3",
      fallback: ["commandcode/qwen/qwen3.7-plus"],
    },
  }));
  const { allowRepo, homeEnv } = await import("./harness.js");
  allowRepo(repo.dir, homeEnv(server.home));

  const started = await callText(server.client, "delegate", { task: "set item.txt to after", difficulty: "hard", root: repo.dir });
  const job = started.match(/^RUNNING (j\w+) /)![1];
  const settled = await callText(server.client, "jobs", { action: "wait", job, seconds: 15, root: repo.dir });
  expect(settled.split("\n")[0]).toMatch(new RegExp(`^OK ${job} .*model=commandcode/qwen/qwen3\\.7-plus`));
  expect(readFileSync(join(repo.dir, "item.txt"), "utf8")).toBe("after\n");

  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(calls).toEqual([
    { n: 1, model: "zai-org/glm-5.3", resume: false },
    { n: 2, model: "qwen/qwen3.7-plus", resume: false },
    { n: 3, model: "qwen/qwen3.7-plus", resume: false },
  ]);
}, slow(30_000));

function execFileSyncSafe(cwd: string) {
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  execFileSync("git", ["add", "-A"], { cwd, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "add src"], { cwd, stdio: "pipe" });
}
