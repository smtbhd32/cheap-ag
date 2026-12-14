import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { expect, onTestFinished, test } from "vitest";
import { SESSION_CONTEXT, recordAgyResult } from "../src/hook.js";
import { writeAgyPlugin } from "../src/install.js";
import { gitBash, normalisePath, which } from "../src/platform.js";
import { hostInstructions } from "../src/server.js";
import { hermeticHome, serverEntry, startServer, tempRepo } from "./harness.js";

const repoDir = join(import.meta.dirname, "..");
const pluginDir = join(repoDir, "plugin");
const { version } = createRequire(import.meta.url)(join(repoDir, "package.json")) as { version: string };
const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));

test("Antigravity plugin manifest, mcp_config.json, and root hooks.json are valid and pinned", () => {
  expect(json(join(pluginDir, ".antigravity-plugin", "plugin.json"))).toMatchObject({ name: "cheapag", version });
  expect(json(join(pluginDir, "mcp_config.json"))).toEqual({
    mcpServers: { cheapag: { command: "npx", args: ["-y", `cheap-agent@${version}`, "agy"] } },
  });
  const hooks = json(join(pluginDir, "hooks.json"));
  expect(hooks.cheapag.SessionStart).toEqual([
    { type: "command", command: `npx -y cheap-agent@${version} hook context agy`, timeout: 60 },
  ]);
  expect(hooks.cheapag.PreToolUse[0]).toMatchObject({ matcher: "*" });
  expect(hooks.cheapag.PreToolUse[0].hooks[0].command).toBe(`npx -y cheap-agent@${version} hook guard`);
  expect(hooks.cheapag.PostToolUse[0].hooks[0].command).toBe(`npx -y cheap-agent@${version} hook result`);
});

test("agy host gets Antigravity instructions (wait=false rule, no sonnet, no /cheapag:allow)", async () => {
  const agy = await startServer({ args: ["agy"] });
  onTestFinished(agy.close);
  expect(agy.client.getServerVersion()).toMatchObject({ name: "cheapag", version });
  const instructions = agy.client.getInstructions()!;
  expect(instructions).toContain("npx cheap-agent allow");
  expect(instructions).toContain("ask the user in chat");
  expect(instructions).toContain("seconds=15");
  expect(instructions).not.toContain("Codex: cheapag's tools");
  expect(instructions).not.toContain("model: sonnet");
  expect(instructions).not.toContain("/cheapag:allow");
  expect(instructions.length).toBeLessThanOrEqual(4096);
});

test("hostInstructions maps sonnet hard_tasks and takeover to self on agy", () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  const { home, env } = hermeticHome();
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify({ hard_tasks: "sonnet", takeover: "sonnet" }));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  let text: string;
  try {
    text = hostInstructions("agy", repo.dir);
  } finally {
    process.env.XDG_CONFIG_HOME = prev;
  }
  expect(text).toContain("For a hard task, do it yourself instead of delegating.");
  expect(text).toContain("After a FAIL or PARTIAL");
  expect(text).not.toContain("model: sonnet");
});

test("writeAgyPlugin produces an isolated Antigravity plugin validated by agy CLI and working under PLUGIN_ROOT", () => {
  const pluginsDir = mkdtempSync(join(tmpdir(), "cheapag-agy-plugins-"));
  onTestFinished(() => rmSync(pluginsDir, { recursive: true, force: true }));
  const { home, env } = hermeticHome();
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  let staged: string;
  try {
    staged = writeAgyPlugin(serverEntry, process.execPath, { pluginsDir });
  } finally {
    process.env.XDG_CONFIG_HOME = prev;
  }

  expect(existsSync(join(staged, ".antigravity-plugin", "plugin.json"))).toBe(true);
  expect(existsSync(join(staged, ".mcp.json"))).toBe(false);
  expect(existsSync(join(staged, "hooks"))).toBe(false);
  expect(json(join(staged, "mcp_config.json"))).toEqual({
    mcpServers: { cheapag: { command: process.execPath, args: [serverEntry, "agy"] } },
  });

  const hooks = json(join(staged, "hooks.json"));
  expect(hooks.cheapag.PreToolUse[0].hooks[0].command).not.toContain("npx -y");

  // Validate with real `agy` CLI if present on PATH
  if (which("agy")) {
    const val = spawnSync("agy", ["plugin", "validate", "--strict", staged], { encoding: "utf8" });
    expect(val.status, val.stdout + val.stderr).toBe(0);
  }

  // Simulate Antigravity running PreToolUse hook from plugin dir (`cwd: staged`, `PLUGIN_ROOT: staged`)
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  execFileSync(process.execPath, [serverEntry, "hook", "on"], { cwd: repo.dir, env });
  const big = Array.from({ length: 25 }, (_, i) => `line${i}`).join("\n");
  const payload = JSON.stringify({
    hookEventName: "PreToolUse",
    conversationId: "conv-agy-1",
    cwd: repo.dir,
    toolCall: { id: "t1", name: "write_file", args: { Path: "big.ts", Content: big, Overwrite: true } },
  });
  const r = spawnSync(gitBash() ?? "sh", ["-c", hooks.cheapag.PreToolUse[0].hooks[0].command], {
    cwd: staged,
    env: { ...env, PLUGIN_ROOT: staged },
    input: payload,
    encoding: "utf8",
  });
  expect(r.status).toBe(0);
  const out = JSON.parse(r.stdout);
  expect(out.decision).toBe("deny");
  expect(out.reason).toContain("Large edit (25 changed lines, over 20)");
});

test("Antigravity SessionStart, PreToolUse edit guard, and PostToolUse takeover protojson contracts", () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  const { home, env } = hermeticHome();
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));

  const runHook = (args: string[], input: object) => {
    const r = spawnSync(process.execPath, [serverEntry, "hook", ...args], {
      cwd: repo.dir,
      env: { ...env, CHEAPAG_NO_UPDATE_CHECK: "1" },
      input: JSON.stringify(input),
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    return JSON.parse(r.stdout);
  };

  // SessionStart emits injectSteps protojson
  const ssExplicit = runHook(["context", "agy"], {});
  expect(ssExplicit).toEqual({ injectSteps: [{ systemMessage: { systemMessage: SESSION_CONTEXT } }] });
  const ssAuto = runHook(["context"], { hookEventName: "SessionStart", conversationId: "c1", workspacePaths: [repo.dir] });
  expect(ssAuto).toEqual({ injectSteps: [{ systemMessage: { systemMessage: SESSION_CONTEXT } }] });

  // PreToolUse off by default emits {}
  expect(runHook(["guard"], {
    hookEventName: "PreToolUse",
    conversationId: "c1",
    cwd: repo.dir,
    toolCall: { id: "1", name: "run_command", args: { CommandLine: "cat > x.js <<EOF\nhi\nEOF" } },
  })).toEqual({});

  // Enable edit guard -> Antigravity tools checked
  execFileSync(process.execPath, [serverEntry, "hook", "on"], { cwd: repo.dir, env });
  const denyWrite = runHook(["guard"], {
    hookEventName: "PreToolUse",
    conversationId: "c1",
    cwd: repo.dir,
    toolCall: { id: "2", name: "run_command", args: { CommandLine: "cat > src/a.js <<EOF\nx\nEOF" } },
  });
  expect(denyWrite.decision).toBe("deny");
  expect(denyWrite.reason).toContain("Bash writing src/a.js");

  const denyEdit = runHook(["guard"], {
    hookEventName: "PreToolUse",
    conversationId: "c1",
    cwd: repo.dir,
    toolCall: {
      id: "3",
      name: "replace_file_content",
      args: {
        TargetFile: "src/b.ts",
        TargetContent: "old",
        ReplacementContent: Array.from({ length: 25 }, (_, i) => `new${i}`).join("\n"),
      },
    },
  });
  expect(denyEdit.decision).toBe("deny");

  // Plan writes and read tools allowed with {}
  expect(runHook(["guard"], {
    hookEventName: "PreToolUse",
    conversationId: "c1",
    cwd: repo.dir,
    toolCall: {
      id: "4",
      name: "write_file",
      args: { Path: join(repo.dir, ".plan", "p.md"), Content: Array.from({ length: 30 }, (_, i) => `${i}`).join("\n") },
    },
  })).toEqual({});

  // Takeover tracking: record OK with tests=pass via agy server bridge -> PostToolUse result -> PreToolUse blocks re-running tests
  recordAgyResult(repo.dir, "OK j1234 step=1 tests=pass");
  expect(runHook(["result"], {
    hookEventName: "PostToolUse",
    conversationId: "c1",
    lastUserInput: "fix bug",
    cwd: repo.dir,
    toolCall: { id: "5", name: "mcp_cheapag_jobs", args: { action: "wait", job: "j1234" } },
  })).toEqual({});

  const denyRetest = runHook(["guard"], {
    hookEventName: "PreToolUse",
    conversationId: "c1",
    lastUserInput: "fix bug",
    cwd: repo.dir,
    toolCall: { id: "6", name: "run_command", args: { CommandLine: "npm test" } },
  });
  expect(denyRetest.decision).toBe("deny");
  expect(denyRetest.reason).toContain("An OK is done");

  // Windows path normalisation check for writeAgyPlugin
  const winPluginsDir = mkdtempSync(join(tmpdir(), "cheapag-agy-win-"));
  onTestFinished(() => rmSync(winPluginsDir, { recursive: true, force: true }));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  let winStaged: string;
  try {
    winStaged = writeAgyPlugin(serverEntry, process.execPath, { platform: "win32", pluginsDir: winPluginsDir });
  } finally {
    process.env.XDG_CONFIG_HOME = prevCfg;
  }
  const winHooks = json(join(winStaged, "hooks.json"));
  expect(winHooks.cheapag.SessionStart[0].command).toBe(`node "${normalisePath(join(home, "config", "cheapag", "bin", "cheapag.cjs"))}" hook context agy`);
});
