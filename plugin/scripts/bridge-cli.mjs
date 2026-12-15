#!/usr/bin/env node
import { resolve } from "node:path";
import { getCmdAuthStatus, getCmdVersion, listCmdModels, resolveCmdBinary } from "./lib/cmd-adapter.mjs";
import { loadWorkspaceConfig, PLUGIN_NAME, PLUGIN_VERSION, resolveDataDir } from "./lib/common.mjs";
import { inspectGitRepo } from "./lib/isolation.mjs";
import { TaskManager } from "./lib/task-store.mjs";

const [cmd, ...rest] = process.argv.slice(2);

function printHelp() {
  console.log(`${PLUGIN_NAME} v${PLUGIN_VERSION} CLI helper

Usage:
  node bridge-cli.mjs doctor [workspaceDir]
  node bridge-cli.mjs models [query] [--refresh]
  node bridge-cli.mjs status [workspaceDir] [taskId]
  node bridge-cli.mjs cleanup [workspaceDir] [--days N]
`);
}

async function main() {
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printHelp();
    process.exit(0);
  }

  if (cmd === "doctor") {
    const wd = resolve(rest[0] || process.cwd());
    const binRes = await resolveCmdBinary();
    if (!binRes.found) {
      console.error(JSON.stringify({ ok: false, errorCode: "CLI_NOT_FOUND", message: binRes.error }, null, 2));
      process.exit(1);
    }
    const ver = await getCmdVersion(binRes.path);
    const auth = await getCmdAuthStatus(binRes.path);
    const git = inspectGitRepo(wd);
    const config = loadWorkspaceConfig(wd);
    const out = {
      ok: auth.authenticated,
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      cliPath: binRes.path,
      cliVersion: ver.version,
      authenticated: auth.authenticated,
      user: auth.user || null,
      defaultModel: auth.defaultModel || null,
      workingDirectory: wd,
      git,
      isolationDefault: git.usableForWorktree && config.allowGit !== false ? "git-worktree" : "snapshot",
      dataDir: resolveDataDir(),
    };
    console.log(JSON.stringify(out, null, 2));
    process.exit(auth.authenticated ? 0 : 3);
  }

  if (cmd === "models") {
    const refresh = rest.includes("--refresh");
    const query = rest.find((a) => !a.startsWith("-")) || "";
    const binRes = await resolveCmdBinary();
    if (!binRes.found) {
      console.error(binRes.error);
      process.exit(1);
    }
    const { models, cached, fetchedAt } = await listCmdModels(binRes.path, resolveDataDir(), { refresh });
    const filtered = query
      ? models.filter((m) => m.id.toLowerCase().includes(query.toLowerCase()) || m.description.toLowerCase().includes(query.toLowerCase()))
      : models;
    console.log(JSON.stringify({ total: models.length, matched: filtered.length, cached, fetchedAt, models: filtered }, null, 2));
    process.exit(0);
  }

  if (cmd === "status") {
    const wd = resolve(rest[0] || process.cwd());
    const taskId = rest[1] || null;
    const manager = new TaskManager();
    const res = await manager.getTaskStatus({ workingDirectory: wd, taskId });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }

  if (cmd === "cleanup") {
    const wd = resolve(rest[0] || process.cwd());
    const daysIdx = rest.indexOf("--days");
    const olderThanDays = daysIdx !== -1 ? Number(rest[daysIdx + 1]) : 7;
    const manager = new TaskManager();
    const res = await manager.cleanup({ workingDirectory: wd, olderThanDays });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }

  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(err.message || String(err));
  process.exit(1);
});
