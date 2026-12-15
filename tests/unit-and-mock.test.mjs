import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  classifyExitCode,
  getCmdAuthStatus,
  getCmdVersion,
  listCmdModels,
  parseModelListOutput,
  resolveCmdBinary,
  verifyModelAvailability,
} from "../plugin/scripts/lib/cmd-adapter.mjs";
import { isProtectedPath, redact } from "../plugin/scripts/lib/common.mjs";
import { TaskManager } from "../plugin/scripts/lib/task-store.mjs";

const FAKE_CMD = resolve("tests/helpers/fake-cmd.mjs");
const MCP_SERVER = resolve("plugin/scripts/mcp-server.mjs");
const HOOK_SCRIPT = resolve("plugin/scripts/hook.mjs");

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), "agy-cmd-bridge-test-"));
  const dataDir = join(root, "data");
  const scenarioFile = join(root, "scenario.json");
  const logFile = join(root, "calls.jsonl");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(scenarioFile, JSON.stringify({}), "utf8");
  chmodSync(FAKE_CMD, 0o755);
  return { root, dataDir, scenarioFile, logFile };
}

function withFakeCmdEnv(envInfo, scenario, fn) {
  const prevBin = process.env.CMD_BRIDGE_BIN;
  const prevData = process.env.CMD_BRIDGE_DATA_DIR;
  const prevScenario = process.env.FAKE_CMD_SCENARIO_FILE;
  const prevLog = process.env.FAKE_CMD_LOG_FILE;

  writeFileSync(envInfo.scenarioFile, JSON.stringify(scenario), "utf8");
  process.env.CMD_BRIDGE_BIN = FAKE_CMD;
  process.env.CMD_BRIDGE_DATA_DIR = envInfo.dataDir;
  process.env.FAKE_CMD_SCENARIO_FILE = envInfo.scenarioFile;
  process.env.FAKE_CMD_LOG_FILE = envInfo.logFile;

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prevBin === undefined) delete process.env.CMD_BRIDGE_BIN;
      else process.env.CMD_BRIDGE_BIN = prevBin;
      if (prevData === undefined) delete process.env.CMD_BRIDGE_DATA_DIR;
      else process.env.CMD_BRIDGE_DATA_DIR = prevData;
      if (prevScenario === undefined) delete process.env.FAKE_CMD_SCENARIO_FILE;
      else process.env.FAKE_CMD_SCENARIO_FILE = prevScenario;
      if (prevLog === undefined) delete process.env.FAKE_CMD_LOG_FILE;
      else process.env.FAKE_CMD_LOG_FILE = prevLog;
    });
}

function createNonGitProject(root, name = "nongit-proj") {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "fake-dep"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "fake-dep", "index.js"), "module.exports = 42;\n");
  writeFileSync(join(dir, "src", "app.mjs"), "export function add(a, b) { return a + b; }\n");
  writeFileSync(join(dir, ".env"), "SECRET_TOKEN=sk-supersecret1234567890abcdef\n");
  writeFileSync(join(dir, "package-lock.json"), "{}\n");
  return dir;
}

function createGitProject(root, name = "git-proj") {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "calc.mjs"), "export const mul = (a, b) => a * b;\n");
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
  return dir;
}

test("1-7: CLI detection, version, models, missing CLI, auth failure, and secret redaction", async () => {
  const env = makeTempEnv();
  try {
    // Missing CLI
    const missing = await resolveCmdBinary(join(env.root, "does-not-exist"));
    assert.equal(missing.found, false);

    await withFakeCmdEnv(env, {}, async () => {
      const bin = await resolveCmdBinary();
      assert.equal(bin.found, true);
      const ver = await getCmdVersion(bin.path);
      assert.equal(ver.version, "1.96.1");

      const auth = await getCmdAuthStatus(bin.path);
      assert.equal(auth.authenticated, true);
      assert.equal(auth.user, "test-user");

      const catalog = await listCmdModels(bin.path, env.dataDir, { refresh: true });
      assert.equal(catalog.models.length, 3);
      assert.equal(catalog.models[0].id, "deepseek/deepseek-v4.1-flash");

      const okModel = await verifyModelAvailability(bin.path, env.dataDir, "qwen3.7-plus");
      assert.equal(okModel.ok, true);
      assert.equal(okModel.resolvedModel, "qwen/qwen3.7-plus");

      // Strict no-fallback on unavailable model
      const badModel = await verifyModelAvailability(bin.path, env.dataDir, "nonexistent-model-xyz");
      assert.equal(badModel.ok, false);
      assert.equal(badModel.errorCode, "MODEL_UNAVAILABLE");
    });

    await withFakeCmdEnv(env, { authError: true }, async () => {
      const authFail = await getCmdAuthStatus(FAKE_CMD);
      assert.equal(authFail.authenticated, false);
      assert.match(authFail.error, /Authentication failed/);
    });

    // Redaction check
    const scrubbed = redact("Authorization: Bearer mytoken123 sk-abc123456789012345 COMMAND_CODE_API_KEY=secret999");
    assert.ok(!scrubbed.includes("mytoken123"));
    assert.ok(!scrubbed.includes("sk-abc123456789012345"));
    assert.ok(!scrubbed.includes("secret999"));

    // Protected path check
    assert.equal(isProtectedPath(".env"), true);
    assert.equal(isProtectedPath(".env.example"), false);
    assert.equal(isProtectedPath("package-lock.json"), true);
    assert.equal(isProtectedPath(".git/config"), true);
    assert.equal(isProtectedPath("src/app.mjs"), false);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("parseModelListOutput parses multi-section live model output including decision model", () => {
  const sample = `Available models  ·  2 models

Open Source

deepseek/deepseek-v4.1-flash                                 V4.1 default
google/models/gemini-4-hydrogen                              models/gemini-4-hydrogen

Pass the full id, or just the short name after the last "/":
cmd --model deepseek/deepseek-v4.1-flash

Decision models (headless only)
typesafe/jev  typed questions in, probabilities out`;
  const parsed = parseModelListOutput(sample);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].shortName, "deepseek-v4.1-flash");
  assert.equal(parsed[1].id, "google/models/gemini-4-hydrogen");
  assert.equal(parsed[2].decisionOnly, true);

  assert.equal(classifyExitCode(3, null, false, false).category, "AUTH_ERROR");
  assert.equal(classifyExitCode(5, null, false, false).category, "RATE_LIMITED");
  assert.equal(classifyExitCode(7, null, false, false).category, "SERVER_ERROR");
  assert.equal(classifyExitCode(10, null, false, false).category, "INSUFFICIENT_CREDITS");
  assert.equal(classifyExitCode(130, null, false, false).category, "INTERRUPTED");
});

test("8-14, 24-30: Non-Git snapshot delegation, context passing, independent verify, land, rollback, and no-auto-accept", async () => {
  const env = makeTempEnv();
  try {
    const proj = createNonGitProject(env.root);
    const mgr = new TaskManager({ dataDir: env.dataDir });

    await withFakeCmdEnv(
      env,
      {
        finalText: "Implemented subtract helper in src/app.mjs",
        writes: [
          {
            path: "src/app.mjs",
            content: "export function add(a, b) { return a + b; }\nexport function sub(a, b) { return a - b; }\n",
          },
          {
            path: "src/app.test.mjs",
            content:
              'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add, sub } from "./app.mjs";\ntest("math", () => { assert.equal(add(2,3), 5); assert.equal(sub(5,2), 3); });\n',
          },
        ],
      },
      async () => {
        const task = await mgr.submitTask({
          task: "Add sub(a, b) and tests",
          workingDirectory: proj,
          relevantFiles: ["src/app.mjs", "src/app.test.mjs"],
          context: "Keep ESM syntax",
          role: "developer",
          model: "deepseek/deepseek-v4.1-flash",
        });

        // Must never introduce git into non-Git project
        assert.equal(existsSync(join(proj, ".git")), false);
        assert.equal(task.isolationMode, "snapshot");
        assert.equal(task.status, "COMPLETED");
        assert.equal(task.workerReportedSuccess, true);

        // Phase 5: must NOT auto-accept or auto-land
        assert.equal(task.landed, false);
        assert.equal(task.independentVerification.status, "pending");
        assert.equal(task.finalAcceptance.status, "pending");

        // Original live file untouched until land
        assert.ok(!readFileSync(join(proj, "src", "app.mjs"), "utf8").includes("sub("));

        // Verify prompt received context & relevantFiles content
        const calls = readFileSync(env.logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
        const printCall = calls.find((c) => c.cmd === "print");
        assert.equal(printCall.hasYolo, true);
        assert.match(printCall.prompt, /Keep ESM syntax/);
        assert.match(printCall.prompt, /export function add/);

        // Diff inspection
        const diff = mgr.getTaskDiff({ workingDirectory: proj, taskId: task.taskId });
        assert.equal(diff.changedFiles.length, 2);
        assert.equal(diff.scopeViolations.length, 0);
        assert.match(diff.patch, /\+export function sub/);

        // Node_modules symlink preserved inside snapshot
        assert.ok(existsSync(join(task.isolatedPath, "node_modules", "fake-dep", "index.js")));

        // Independent test verification inside isolated workspace
        const verifyRes = await mgr.runIndependentChecks({
          workingDirectory: proj,
          taskId: task.taskId,
          commands: ["node --test src/app.test.mjs"],
          target: "isolated",
        });
        assert.equal(verifyRes.testsPassed, true);

        // Land changes with automatic backup
        const landed = await mgr.landTask({ workingDirectory: proj, taskId: task.taskId, action: "apply" });
        assert.equal(landed.ok, true);
        assert.ok(landed.backupId);
        assert.ok(readFileSync(join(proj, "src", "app.mjs"), "utf8").includes("sub("));

        // Accept explicitly
        const accepted = mgr.recordAcceptance({
          workingDirectory: proj,
          taskId: task.taskId,
          verificationStatus: "verified",
          verificationSummary: "Inspected diff and ran node --test",
          acceptanceStatus: "accepted",
          acceptanceReason: "All tests pass cleanly",
        });
        assert.equal(accepted.finalAcceptance.status, "accepted");

        // Verify rollback restores original live state cleanly
        const rb = await mgr.landTask({
          workingDirectory: proj,
          taskId: task.taskId,
          action: "rollback",
          backupId: landed.backupId,
        });
        assert.equal(rb.ok, true);
        assert.ok(!readFileSync(join(proj, "src", "app.mjs"), "utf8").includes("sub("));
        assert.equal(existsSync(join(proj, "src", "app.test.mjs")), false);
      }
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("12 & 26: Read-only roles omit --yolo and protected files cannot land", async () => {
  const env = makeTempEnv();
  try {
    const proj = createNonGitProject(env.root);
    const mgr = new TaskManager({ dataDir: env.dataDir });

    await withFakeCmdEnv(env, { attemptWriteInReadOnly: true }, async () => {
      const roTask = await mgr.submitTask({
        task: "Review src/app.mjs",
        workingDirectory: proj,
        relevantFiles: ["src/app.mjs"],
        role: "reviewer",
      });
      assert.equal(roTask.readOnly, true);
      assert.equal(roTask.executionMode, "isolated-session");
      assert.equal(roTask.blockedTools.length, 1);
      assert.equal(existsSync(join(proj, "blocked.txt")), false);
      const calls = readFileSync(env.logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const printCall = calls.find((c) => c.cmd === "print");
      assert.equal(printCall.hasYolo, false);
    });

    // Protected path check during land
    await withFakeCmdEnv(
      env,
      { writes: [{ path: "package-lock.json", content: '{"hacked":true}\n' }] },
      async () => {
        const badTask = await mgr.submitTask({
          task: "Edit lockfile",
          workingDirectory: proj,
          role: "developer",
        });
        assert.deepEqual(badTask.protectedViolations, ["package-lock.json"]);
        const landRes = await mgr.landTask({ workingDirectory: proj, taskId: badTask.taskId, action: "apply" });
        assert.equal(landRes.ok, false);
        assert.equal(landRes.errorCode, "PROTECTED_PATH_VIOLATION");
        assert.equal(readFileSync(join(proj, "package-lock.json"), "utf8"), "{}\n");
      }
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("15-21: Failure exit codes, timeout, background + wait, cancellation, crash recovery, and retry limits", async () => {
  const env = makeTempEnv();
  try {
    const proj = createGitProject(env.root);
    const mgr = new TaskManager({ dataDir: env.dataDir });

    // Exit 8 max turns failure
    await withFakeCmdEnv(env, { exitCode: 8 }, async () => {
      const t = await mgr.submitTask({
        task: "Long task",
        workingDirectory: proj,
        isolationMode: "git-worktree",
        maxRetries: 1,
      });
      assert.equal(t.status, "FAILED");
      assert.equal(t.errorCategory, "MAX_TURNS_REACHED");
      assert.equal(t.exitCode, 8);
      assert.equal(t.isolationMode, "git-worktree");

      // Retry #1 succeeds
      writeFileSync(
        env.scenarioFile,
        JSON.stringify({
          onResumeWrites: [{ path: "src/calc.mjs", content: "export const mul = (a, b) => Number(a) * Number(b);\n" }],
          resumeText: "Finished on resume",
        })
      );
      const r1 = await mgr.retryTask({
        workingDirectory: proj,
        taskId: t.taskId,
        correctionPrompt: "Finish it",
        resumeSession: true,
      });
      assert.equal(r1.status, "COMPLETED");
      assert.equal(r1.attempt, 2);

      // Retry #2 hits maxRetries=1 limit
      await assert.rejects(
        () => mgr.retryTask({ workingDirectory: proj, taskId: t.taskId }),
        (err) => err.code === "RETRY_LIMIT_REACHED"
      );

      // Discard unlanded worktree so subsequent tests in this project don't collide on whole-repo ownership
      await mgr.landTask({ workingDirectory: proj, taskId: t.taskId, action: "discard" });
    });

    // Timeout
    await withFakeCmdEnv(env, { sleepMs: 4000 }, async () => {
      const tOut = await mgr.submitTask({
        task: "Slow task",
        workingDirectory: proj,
        timeoutSeconds: 1,
      });
      assert.equal(tOut.status, "TIMED_OUT");
      assert.equal(tOut.errorCategory, "TIMED_OUT");
    });

    // Background execution + cancellation
    await withFakeCmdEnv(env, { sleepMs: 8000 }, async () => {
      const bg = await mgr.submitTask({
        task: "Background slow task",
        workingDirectory: proj,
        relevantFiles: ["src/calc.mjs"],
        background: true,
      });
      assert.equal(bg.status, "RUNNING");
      const cancelled = await mgr.cancelTask({ workingDirectory: proj, taskId: bg.taskId });
      assert.equal(cancelled.task.status, "CANCELLED");
    });

    // Background execution + wait retrieval
    await withFakeCmdEnv(
      env,
      { sleepMs: 300, writes: [{ path: "src/extra.mjs", content: "export const ok = true;\n" }] },
      async () => {
        const bg2 = await mgr.submitTask({
          task: "Quick background task",
          workingDirectory: proj,
          relevantFiles: ["src/extra.mjs"],
          background: true,
        });
        assert.equal(bg2.status, "RUNNING");
        const waited = await mgr.getTaskStatus({ workingDirectory: proj, taskId: bg2.taskId, waitSeconds: 10 });
        assert.equal(waited.task.status, "COMPLETED");
        assert.equal(waited.task.changedFiles.length, 1);
      }
    );

    // Crash recovery for orphaned PID
    const orphanId = "t_orphan_dead_pid";
    const orphanFile = mgr.taskFile(proj, orphanId);
    mkdirSync(join(orphanFile, ".."), { recursive: true });
    writeFileSync(
      orphanFile,
      JSON.stringify({
        taskId: orphanId,
        status: "RUNNING",
        pid: 999999,
        sessionId: "sess-orphan-1",
        startedAt: new Date().toISOString(),
      })
    );
    const mgr2 = new TaskManager({ dataDir: env.dataDir });
    const list = mgr2.listTasks(proj);
    const rec = list.find((x) => x.taskId === orphanId);
    assert.equal(rec.status, "FAILED");
    assert.equal(rec.errorCategory, "INTERRUPTED_PROCESS");
    assert.equal(rec.recoverable, true);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("22-23 & 28: Concurrent disjoint vs overlapping ownership, live SHA conflict detection, and intentional test failure guard", async () => {
  const env = makeTempEnv();
  try {
    const proj = createNonGitProject(env.root);
    writeFileSync(join(proj, "src", "other.mjs"), "export const y = 1;\n");
    const mgr = new TaskManager({ dataDir: env.dataDir });

    await withFakeCmdEnv(env, { sleepMs: 500 }, async () => {
      const tA = await mgr.submitTask({
        task: "Task A on app",
        workingDirectory: proj,
        relevantFiles: ["src/app.mjs"],
        background: true,
      });
      // Overlapping task on src/app.mjs must fail immediately
      await assert.rejects(
        () =>
          mgr.submitTask({
            task: "Overlapping task",
            workingDirectory: proj,
            relevantFiles: ["src/app.mjs"],
          }),
        (err) => err.code === "FILE_OWNERSHIP_CONFLICT"
      );
      // Disjoint task on src/other.mjs runs concurrently
      const tB = await mgr.submitTask({
        task: "Task B on other",
        workingDirectory: proj,
        relevantFiles: ["src/other.mjs"],
        background: true,
      });
      assert.equal(tB.status, "RUNNING");
      await mgr.getTaskStatus({ workingDirectory: proj, taskId: tA.taskId, waitSeconds: 10 });
      await mgr.getTaskStatus({ workingDirectory: proj, taskId: tB.taskId, waitSeconds: 10 });
    });

    // External modification conflict on land + intentional failing test guard
    await withFakeCmdEnv(
      env,
      {
        writes: [
          { path: "src/app.mjs", content: "export function add(a, b) { return a + b + 1; }\n" },
          { path: "src/broken.test.mjs", content: 'import assert from "node:assert/strict"; assert.equal(1, 2);\n' },
          { path: "src/unrelated.mjs", content: "// unexpected edit outside scope\n" },
        ],
      },
      async () => {
        const t = await mgr.submitTask({
          task: "Break math intentionally",
          workingDirectory: proj,
          relevantFiles: ["src/app.mjs", "src/broken.test.mjs"],
        });
        assert.deepEqual(t.scopeViolations, ["src/unrelated.mjs"]);
        // Run independent test -> fails!
        const ver = await mgr.runIndependentChecks({
          workingDirectory: proj,
          taskId: t.taskId,
          commands: ["node src/broken.test.mjs"],
          target: "isolated",
        });
        assert.equal(ver.testsPassed, false);

        // Must refuse acceptance when tests failed without override
        assert.throws(
          () =>
            mgr.recordAcceptance({
              workingDirectory: proj,
              taskId: t.taskId,
              verificationStatus: "verified",
              acceptanceStatus: "accepted",
            }),
          /Cannot accept task when independent tests failed/
        );

        // Modify live src/app.mjs externally -> conflict on land!
        writeFileSync(join(proj, "src", "app.mjs"), "// external edit\nexport const z = 9;\n");
        const conflictLand = await mgr.landTask({ workingDirectory: proj, taskId: t.taskId, action: "apply" });
        assert.equal(conflictLand.ok, false);
        assert.equal(conflictLand.errorCode, "CONFLICT");
        assert.ok(readFileSync(join(proj, "src", "app.mjs"), "utf8").includes("external edit"));
      }
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("MCP server stdio protocol and Antigravity hooks JSON contract", async () => {
  const env = makeTempEnv();
  try {
    // Test hooks protojson
    const sessionOut = JSON.parse(
      execFileSync("node", [HOOK_SCRIPT, "session-start"], { input: "{}", encoding: "utf8" })
    );
    assert.ok(Array.isArray(sessionOut.injectSteps));

    const preAsk = JSON.parse(
      execFileSync("node", [HOOK_SCRIPT, "pre-tool"], {
        input: JSON.stringify({
          toolCall: { name: "mcp_command-code-bridge_bridge_delegate", args: { permissionMode: "workspace-write" } },
        }),
        encoding: "utf8",
      })
    );
    assert.equal(preAsk.decision, "ask");

    const postRedacted = JSON.parse(
      execFileSync("node", [HOOK_SCRIPT, "post-tool"], {
        input: JSON.stringify({ result: "token sk-secret1234567890abcdef leaked" }),
        encoding: "utf8",
      })
    );
    assert.ok(!postRedacted.overwriteResult.includes("sk-secret1234567890abcdef"));

    // Test MCP stdio initialize + tools/list + bridge_doctor
    writeFileSync(env.scenarioFile, JSON.stringify({}), "utf8");
    const mcpResponses = await new Promise((resolveMcp, rejectMcp) => {
      const child = spawn("node", [MCP_SERVER], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          CMD_BRIDGE_BIN: FAKE_CMD,
          CMD_BRIDGE_DATA_DIR: env.dataDir,
          FAKE_CMD_SCENARIO_FILE: env.scenarioFile,
        },
      });
      const out = [];
      let buf = "";
      child.stdout.on("data", (d) => {
        buf += d.toString();
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const l of lines) {
          if (l.trim()) out.push(JSON.parse(l));
        }
        if (out.length >= 3) {
          child.stdin.end();
        }
      });
      child.on("close", () => resolveMcp(out));
      child.on("error", rejectMcp);

      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n"
      );
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "bridge_doctor", arguments: { workingDirectory: env.root } },
        }) + "\n"
      );
    });

    assert.equal(mcpResponses[0].id, 1);
    assert.equal(mcpResponses[0].result.serverInfo.name, "command-code-bridge");
    assert.equal(mcpResponses[1].id, 2);
    assert.equal(mcpResponses[1].result.tools.length, 12);
    const docPayload = JSON.parse(mcpResponses[2].result.content[0].text);
    assert.equal(docPayload.ok, true);
    assert.equal(docPayload.cliVersion, "1.96.1");
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});
