import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  getCmdAuthStatus,
  getCmdVersion,
  listCmdModels,
  resolveCmdBinary,
  verifyModelAvailability,
} from "../plugin/scripts/lib/cmd-adapter.mjs";
import { TaskManager } from "../plugin/scripts/lib/task-store.mjs";

const MODEL = process.env.CMD_BRIDGE_TEST_MODEL || "deepseek/deepseek-v4.1-flash";

test("Live CMD E2E: CLI, auth, catalog, read-only research, non-Git coding + independent verify + land + accept", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-cmd-live-nongit-"));
  const dataDir = join(root, "bridge-data");
  const proj = join(root, "app");
  mkdirSync(join(proj, "src"), { recursive: true });
  mkdirSync(join(proj, "test"), { recursive: true });
  writeFileSync(
    join(proj, "src", "math.mjs"),
    "// Utility module\nexport function add(a, b) {\n  return a + b;\n}\n",
    "utf8"
  );

  const prevData = process.env.CMD_BRIDGE_DATA_DIR;
  process.env.CMD_BRIDGE_DATA_DIR = dataDir;

  try {
    // 1-3: Real CLI, version, auth, live model check
    const bin = await resolveCmdBinary();
    assert.equal(bin.found, true, "cmd binary must be installed");
    const ver = await getCmdVersion(bin.path);
    assert.match(ver.version, /^\d+\.\d+\.\d+/);

    const auth = await getCmdAuthStatus(bin.path);
    assert.equal(auth.authenticated, true, "cmd must be authenticated");

    const catalog = await listCmdModels(bin.path, dataDir, { refresh: true });
    assert.ok(catalog.models.length >= 20, `expected >=20 models, got ${catalog.models.length}`);

    const goodModel = await verifyModelAvailability(bin.path, dataDir, MODEL);
    assert.equal(goodModel.ok, true);

    const badModel = await verifyModelAvailability(bin.path, dataDir, "nonexistent/fake-model-999");
    assert.equal(badModel.ok, false);
    assert.equal(badModel.errorCode, "MODEL_UNAVAILABLE");

    const mgr = new TaskManager({ dataDir });

    // 4. Real read-only Researcher task
    const researchTask = await mgr.submitTask({
      task: "Inspect src/math.mjs and reply with the exact exported function name and what it returns. Do not modify any files.",
      workingDirectory: proj,
      relevantFiles: ["src/math.mjs"],
      role: "researcher",
      model: MODEL,
      maxTurns: 8,
      timeoutSeconds: 60,
    });
    assert.equal(researchTask.status, "COMPLETED");
    assert.equal(researchTask.readOnly, true);
    assert.equal(researchTask.executionMode, "isolated-session");
    assert.equal(researchTask.changedFiles.length, 0);
    assert.match(researchTask.workerSummary, /add/);

    // 5. Real Developer coding task in Non-Git workspace
    const devTask = await mgr.submitTask({
      task: "In src/math.mjs, keep add(a, b) and add export function clamp(value, min, max) returning Math.min(Math.max(value, min), max). Also create test/math.test.mjs using node:test and node:assert/strict testing both add and clamp (including out-of-range low, in-range, and out-of-range high). Run node --test test/math.test.mjs.",
      workingDirectory: proj,
      relevantFiles: ["src/math.mjs", "test/math.test.mjs"],
      context: "Use pure ESM (.mjs) and Node built-in node:test.",
      role: "developer",
      model: MODEL,
      maxTurns: 15,
      timeoutSeconds: 90,
    });

    assert.equal(existsSync(join(proj, ".git")), false, "Must NEVER run git init on non-Git project");
    assert.equal(devTask.isolationMode, "snapshot");
    assert.equal(devTask.status, "COMPLETED");
    assert.equal(devTask.workerReportedSuccess, true);
    assert.equal(devTask.landed, false, "Must not auto-land before independent review");
    assert.equal(devTask.independentVerification.status, "pending");
    assert.equal(devTask.finalAcceptance.status, "pending");

    // Live project untouched before land
    assert.ok(!readFileSync(join(proj, "src", "math.mjs"), "utf8").includes("clamp"));
    assert.equal(existsSync(join(proj, "test", "math.test.mjs")), false);

    // Inspect diff
    const diff = mgr.getTaskDiff({ workingDirectory: proj, taskId: devTask.taskId });
    assert.ok(diff.changedFiles.some((f) => f.path === "src/math.mjs"));
    assert.ok(diff.changedFiles.some((f) => f.path === "test/math.test.mjs"));
    assert.equal(diff.scopeViolations.length, 0);

    // Independent verification in isolated snapshot
    const verifyIso = await mgr.runIndependentChecks({
      workingDirectory: proj,
      taskId: devTask.taskId,
      commands: ["node --test test/math.test.mjs"],
      target: "isolated",
    });
    assert.equal(verifyIso.testsPassed, true);

    // Land changes + verify live + accept
    const landed = await mgr.landTask({ workingDirectory: proj, taskId: devTask.taskId, action: "apply" });
    assert.equal(landed.ok, true);
    assert.ok(landed.backupId);
    assert.ok(readFileSync(join(proj, "src", "math.mjs"), "utf8").includes("clamp"));
    assert.ok(existsSync(join(proj, "test", "math.test.mjs")));

    const verifyLive = await mgr.runIndependentChecks({
      workingDirectory: proj,
      taskId: devTask.taskId,
      commands: ["node --test test/math.test.mjs"],
      target: "live",
    });
    assert.equal(verifyLive.testsPassed, true);

    const accepted = mgr.recordAcceptance({
      workingDirectory: proj,
      taskId: devTask.taskId,
      verificationStatus: "verified",
      verificationSummary: "Reviewed diff in snapshot and independently ran node --test in isolated and live workspaces.",
      acceptanceStatus: "accepted",
      acceptanceReason: "Clean ESM implementation and passing independent tests.",
    });
    assert.equal(accepted.finalAcceptance.status, "accepted");
  } finally {
    if (prevData === undefined) delete process.env.CMD_BRIDGE_DATA_DIR;
    else process.env.CMD_BRIDGE_DATA_DIR = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Live CMD E2E: Git worktree isolation + bugfix + background wait", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-cmd-live-git-"));
  const dataDir = join(root, "bridge-data");
  const proj = join(root, "git-repo");
  mkdirSync(join(proj, "src"), { recursive: true });
  mkdirSync(join(proj, "test"), { recursive: true });
  writeFileSync(
    join(proj, "src", "strings.mjs"),
    "export function reverseWords(s) {\n  // Bug: splits by character instead of whitespace\n  return s.split('').reverse().join('');\n}\n",
    "utf8"
  );
  writeFileSync(
    join(proj, "test", "strings.test.mjs"),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { reverseWords } from "../src/strings.mjs";\ntest("reverseWords", () => {\n  assert.equal(reverseWords("hello world"), "world hello");\n});\n',
    "utf8"
  );
  execFileSync("git", ["init"], { cwd: proj, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: proj, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: proj, stdio: "pipe" });
  execFileSync("git", ["add", "."], { cwd: proj, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial buggy repo"], { cwd: proj, stdio: "pipe" });

  const prevData = process.env.CMD_BRIDGE_DATA_DIR;
  process.env.CMD_BRIDGE_DATA_DIR = dataDir;

  try {
    const mgr = new TaskManager({ dataDir });
    const bgTask = await mgr.submitTask({
      task: "Fix reverseWords in src/strings.mjs so it reverses words separated by spaces (making test/strings.test.mjs pass). Do not change test/strings.test.mjs.",
      workingDirectory: proj,
      relevantFiles: ["src/strings.mjs"],
      role: "debugger",
      model: MODEL,
      maxTurns: 12,
      timeoutSeconds: 90,
      background: true,
    });
    assert.equal(bgTask.status, "RUNNING");
    assert.equal(bgTask.isolationMode, "git-worktree");

    const settled = await mgr.getTaskStatus({
      workingDirectory: proj,
      taskId: bgTask.taskId,
      waitSeconds: 90,
    });
    assert.equal(settled.task.status, "COMPLETED");
    assert.ok(settled.task.sessionId);

    const diff = mgr.getTaskDiff({ workingDirectory: proj, taskId: bgTask.taskId });
    assert.ok(diff.changedFiles.some((f) => f.path === "src/strings.mjs"));

    const verifyRes = await mgr.runIndependentChecks({
      workingDirectory: proj,
      taskId: bgTask.taskId,
      commands: ["node --test test/strings.test.mjs"],
      target: "isolated",
    });
    assert.equal(verifyRes.testsPassed, true);

    const landed = await mgr.landTask({ workingDirectory: proj, taskId: bgTask.taskId, action: "apply" });
    assert.equal(landed.ok, true);

    const accepted = mgr.recordAcceptance({
      workingDirectory: proj,
      taskId: bgTask.taskId,
      verificationStatus: "verified",
      verificationSummary: "Verified reverseWords bugfix passes test/strings.test.mjs",
      acceptanceStatus: "accepted",
      acceptanceReason: "Bug fixed cleanly in git worktree and verified.",
    });
    assert.equal(accepted.finalAcceptance.status, "accepted");
  } finally {
    if (prevData === undefined) delete process.env.CMD_BRIDGE_DATA_DIR;
    else process.env.CMD_BRIDGE_DATA_DIR = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});
