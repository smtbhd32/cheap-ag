import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  assertInsideRoot,
  isPidAlive,
  isProtectedPath,
  normalizeRelPath,
  projectDataDir,
  readJsonSafe,
  redact,
  sha256Buffer,
  writeJsonAtomic,
} from "./common.mjs";

const LOCK_TIMEOUT_MS = Number(process.env.CMD_BRIDGE_LOCK_TIMEOUT_MS) || 30_000;

function gitExec(cwd, args, extraEnv = {}) {
  return execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...extraEnv },
  }).toString("utf8");
}

function gitSpawn(cwd, args, extraEnv = {}) {
  return spawnSync("git", args, {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...extraEnv },
  });
}

/**
 * Inspects whether `workspaceRoot` is inside a clean Git repository with >= 1 commit
 * and no merge/rebase/conflict in progress. Never initializes Git.
 */
export function inspectGitRepo(workspaceRoot) {
  const root = resolve(workspaceRoot);
  const top = gitSpawn(root, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) return { isGit: false, reason: "Not inside a Git repository" };
  const toplevel = resolve(top.stdout.trim());
  const headCheck = gitSpawn(toplevel, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (headCheck.status !== 0) {
    return { isGit: true, toplevel, hasCommits: false, usableForWorktree: false, reason: "Git repository has no commits (HEAD missing)" };
  }
  const markers = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"];
  for (const marker of markers) {
    const p = gitSpawn(toplevel, ["rev-parse", "--path-format=absolute", "--git-path", marker]);
    if (p.status === 0 && existsSync(p.stdout.trim())) {
      return { isGit: true, toplevel, hasCommits: true, usableForWorktree: false, reason: `Git operation in progress (${marker})` };
    }
  }
  const unmerged = gitSpawn(toplevel, ["ls-files", "--unmerged"]);
  if (unmerged.status === 0 && unmerged.stdout.trim()) {
    return { isGit: true, toplevel, hasCommits: true, usableForWorktree: false, reason: "Unresolved Git merge conflicts present" };
  }
  return { isGit: true, toplevel, hasCommits: true, usableForWorktree: true, relSubdir: normalizeRelPath(relative(toplevel, root)) };
}

/**
 * Selects the isolation mode without ever introducing `git init` into user projects.
 */
export function selectIsolationMode(workspaceRoot, requestedMode = "auto", config = {}) {
  const mode = (requestedMode || config.isolationMode || "auto").toLowerCase();
  const gitInfo = config.allowGit === false ? { isGit: false, reason: "Git disabled by project config" } : inspectGitRepo(workspaceRoot);

  if (mode === "none") {
    return { mode: "none", gitInfo };
  }
  if (mode === "git-worktree") {
    if (config.allowGit === false) {
      throw new Error("git-worktree isolation requested, but allowGit is false in project config");
    }
    if (!gitInfo.usableForWorktree) {
      throw new Error(`git-worktree isolation requested but unavailable: ${gitInfo.reason}`);
    }
    return { mode: "git-worktree", gitInfo };
  }
  if (mode === "snapshot") {
    return { mode: "snapshot", gitInfo };
  }
  if (mode === "auto") {
    if (config.allowGit !== false && gitInfo.usableForWorktree) {
      return { mode: "git-worktree", gitInfo };
    }
    return { mode: "snapshot", gitInfo };
  }
  throw new Error(`Unknown isolationMode "${requestedMode}". Use auto, git-worktree, snapshot, or none.`);
}

/**
 * Advisory file lock using atomic exclusive creation (`wx`), breaking dead-PID locks safely.
 */
export async function withProjectLock(workspaceRoot, dataDir, fn) {
  const projDir = projectDataDir(workspaceRoot, dataDir);
  const lockPath = join(projDir, "workspace.lock");
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const token = randomBytes(8).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() });

  for (;;) {
    try {
      writeFileSync(lockPath, payload, { flag: "wx" });
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const holder = readJsonSafe(lockPath);
      if (holder && holder.pid && !isPidAlive(holder.pid)) {
        try {
          unlinkSync(lockPath);
        } catch {
          // another waiter removed it
        }
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for workspace lock ${lockPath} (held by pid ${holder?.pid ?? "unknown"})`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  try {
    return await fn(projDir);
  } finally {
    const cur = readJsonSafe(lockPath);
    if (cur?.token === token) {
      try {
        unlinkSync(lockPath);
      } catch {
        // already removed
      }
    }
  }
}

/**
 * Unlinks symlinked dependency dirs cleanly before deleting any isolated workspace.
 */
export function removeTrackedLinks(links = []) {
  for (const linkPath of links) {
    try {
      const st = lstatSync(linkPath);
      if (st.isSymbolicLink()) unlinkSync(linkPath);
    } catch {
      // already absent
    }
  }
}

function hashFileIfExists(filePath) {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile()) return null;
    return {
      sha256: sha256Buffer(readFileSync(filePath)),
      mode: st.mode & 0o777,
      size: st.size,
    };
  } catch {
    return null;
  }
}

function walkFiles(rootDir, excludeSet, prefix = "", out = new Map()) {
  if (!existsSync(rootDir)) return out;
  const entries = readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (excludeSet.has(entry.name) || excludeSet.has(rel)) continue;
    const full = join(rootDir, entry.name);
    if (entry.isSymbolicLink()) continue; // never follow directory symlinks into shared dependencies
    if (entry.isDirectory()) {
      walkFiles(full, excludeSet, rel, out);
    } else if (entry.isFile()) {
      const st = statSync(full);
      out.set(rel, {
        sha256: sha256Buffer(readFileSync(full)),
        mode: st.mode & 0o777,
        size: st.size,
      });
    }
  }
  return out;
}

/**
 * Creates an isolated per-task workspace using either Git worktree or pure filesystem snapshot.
 */
export function createIsolatedWorkspace({
  taskId,
  workspaceRoot,
  dataDir,
  mode,
  gitInfo,
  config,
}) {
  const root = resolve(workspaceRoot);
  const projDir = projectDataDir(root, dataDir);
  const linkDirs = Array.isArray(config.linkDirs) ? config.linkDirs : [];

  if (mode === "none") {
    return {
      mode: "none",
      workspaceRoot: root,
      isolatedPath: root,
      links: [],
      linkedRel: [],
      baselineHashes: {},
      hadCommandCodeDir: existsSync(join(root, ".commandcode")),
    };
  }

  if (mode === "git-worktree") {
    const toplevel = gitInfo.toplevel;
    const relSubdir = gitInfo.relSubdir || "";
    const worktreeRoot = join(projDir, "worktrees", taskId);
    mkdirSync(dirname(worktreeRoot), { recursive: true });
    const head = gitExec(toplevel, ["rev-parse", "HEAD"]).trim();
    const stash = gitExec(toplevel, ["stash", "create"]).trim() || null;
    gitExec(toplevel, ["worktree", "add", "--detach", worktreeRoot, head]);

    const links = [];
    const linkedRel = [];
    try {
      if (stash) {
        gitExec(worktreeRoot, ["stash", "apply", "--quiet", stash]);
      }
      const excludeArgs = [".commandcode", ...linkDirs].map((d) => `:(exclude,top,literal)${d}`);
      const untrackedRaw = gitExec(toplevel, ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ...excludeArgs]);
      const untracked = untrackedRaw.split("\0").filter((f) => f && !f.endsWith("/"));
      for (const rel of untracked) {
        const src = join(toplevel, rel);
        const dst = join(worktreeRoot, rel);
        if (!existsSync(src)) continue;
        const st = lstatSync(src);
        if (st.isFile() || st.isSymbolicLink()) {
          mkdirSync(dirname(dst), { recursive: true });
          copyFileSync(src, dst);
        }
      }
      for (const dir of linkDirs) {
        const src = join(toplevel, dir);
        const dst = join(worktreeRoot, dir);
        if (existsSync(src) && statSync(src).isDirectory() && !existsSync(dst)) {
          mkdirSync(dirname(dst), { recursive: true });
          symlinkSync(src, dst, "dir");
          links.push(dst);
          linkedRel.push(normalizeRelPath(dir));
        }
      }
      // Build baseline tree inside worktree index (throwaway index)
      const notIgnoredLinked = linkedRel.filter(
        (p) => gitSpawn(worktreeRoot, ["check-ignore", "-q", "--", p]).status !== 0
      );
      const addExcludes = [".commandcode", ...notIgnoredLinked].map((d) => `:(exclude,top,literal)${d}`);
      gitExec(worktreeRoot, ["add", "-A", "--", ".", ...addExcludes]);
      const baseTree = gitExec(worktreeRoot, ["write-tree"]).trim();
      const isolatedPath = relSubdir ? join(worktreeRoot, relSubdir) : worktreeRoot;
      const hadCommandCodeDir = existsSync(join(isolatedPath, ".commandcode"));

      return {
        mode: "git-worktree",
        workspaceRoot: root,
        gitToplevel: toplevel,
        relSubdir,
        worktreeRoot,
        isolatedPath,
        head,
        stash,
        baseTree,
        links,
        linkedRel,
        hadCommandCodeDir,
      };
    } catch (err) {
      removeTrackedLinks(links);
      try {
        gitExec(toplevel, ["worktree", "remove", "--force", worktreeRoot]);
      } catch {
        rmSync(worktreeRoot, { recursive: true, force: true });
        gitSpawn(toplevel, ["worktree", "prune"]);
      }
      throw err;
    }
  }

  // Pure non-Git snapshot mode
  const snapDir = join(projDir, "snapshots", taskId);
  const workDir = join(snapDir, "work");
  mkdirSync(workDir, { recursive: true });
  const excludeSet = new Set([...(config.snapshotExcludeDirs || []), ...linkDirs, ".git"]);
  const baselineMap = walkFiles(root, excludeSet);
  const baselineHashes = {};
  for (const [rel, meta] of baselineMap.entries()) {
    baselineHashes[rel] = meta;
    const src = join(root, rel);
    const dst = join(workDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    chmodSync(dst, meta.mode);
  }
  const links = [];
  const linkedRel = [];
  for (const dir of linkDirs) {
    const src = join(root, dir);
    const dst = join(workDir, dir);
    if (existsSync(src) && statSync(src).isDirectory() && !existsSync(dst)) {
      mkdirSync(dirname(dst), { recursive: true });
      symlinkSync(src, dst, "dir");
      links.push(dst);
      linkedRel.push(normalizeRelPath(dir));
    }
  }
  writeJsonAtomic(join(snapDir, "baseline.json"), baselineHashes);

  return {
    mode: "snapshot",
    workspaceRoot: root,
    snapshotDir: snapDir,
    isolatedPath: workDir,
    links,
    linkedRel,
    baselineHashes,
    hadCommandCodeDir: existsSync(join(root, ".commandcode")),
  };
}

/**
 * Simple fallback line diff when `diff -u` is unavailable.
 */
function fallbackUnifiedDiff(relPath, beforeText, afterText) {
  const aLines = beforeText.split(/\r?\n/);
  const bLines = afterText.split(/\r?\n/);
  const out = [`--- a/${relPath}`, `+++ b/${relPath}`, `@@ -1,${aLines.length} +1,${bLines.length} @@`];
  for (const l of aLines) out.push(`-${l}`);
  for (const l of bLines) out.push(`+${l}`);
  return out.join("\n");
}

function unifiedFileDiff(relPath, beforeBuf, afterBuf) {
  const beforeStr = beforeBuf ? beforeBuf.toString("utf8") : "";
  const afterStr = afterBuf ? afterBuf.toString("utf8") : "";
  const tmpBase = `/tmp/cmd_bridge_diff_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const fA = `${tmpBase}.a`;
  const fB = `${tmpBase}.b`;
  try {
    writeFileSync(fA, beforeStr, "utf8");
    writeFileSync(fB, afterStr, "utf8");
    const res = spawnSync("diff", ["-u", "--label", `a/${relPath}`, "--label", `b/${relPath}`, fA, fB], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.status === 0) return "";
    if (res.status === 1 && res.stdout) return res.stdout;
    return fallbackUnifiedDiff(relPath, beforeStr, afterStr);
  } catch {
    return fallbackUnifiedDiff(relPath, beforeStr, afterStr);
  } finally {
    rmSync(fA, { force: true });
    rmSync(fB, { force: true });
  }
}

function countLineDelta(beforeBuf, afterBuf) {
  const beforeLines = beforeBuf ? beforeBuf.toString("utf8").split(/\r?\n/).length : 0;
  const afterLines = afterBuf ? afterBuf.toString("utf8").split(/\r?\n/).length : 0;
  return {
    add: afterBuf && !beforeBuf ? afterLines : Math.max(0, afterLines - beforeLines),
    del: beforeBuf && !afterBuf ? beforeLines : Math.max(0, beforeLines - afterLines),
  };
}

export function isPathInScope(relPath, scopeFiles = []) {
  if (!Array.isArray(scopeFiles) || scopeFiles.length === 0) return true;
  const norm = normalizeRelPath(relPath);
  for (const s of scopeFiles) {
    const scope = normalizeRelPath(String(s));
    if (!scope) continue;
    if (norm === scope || norm.startsWith(scope + "/")) return true;
  }
  return false;
}

/**
 * Computes changed files, unified diff patch, and scope/protected path violations.
 */
export function computeIsolationDiff({ isolationState, scopeFiles = [], config = {} }) {
  const allowedProtected = config.allowedProtectedFiles || [];
  if (isolationState.mode === "none") {
    return {
      changedFiles: [],
      patch: "",
      scopeViolations: [],
      protectedViolations: [],
      note: "Isolation mode is 'none'; diff must be inspected via workspace status.",
    };
  }

  if (isolationState.mode === "git-worktree") {
    const wt = isolationState.worktreeRoot;
    const relSub = isolationState.relSubdir ? isolationState.relSubdir + "/" : "";
    const notIgnoredLinked = (isolationState.linkedRel || []).filter(
      (p) => gitSpawn(wt, ["check-ignore", "-q", "--", p]).status !== 0
    );
    const excludeCmdCode = isolationState.hadCommandCodeDir ? [] : [relSub ? `${relSub}.commandcode` : ".commandcode"];
    const excludes = [...excludeCmdCode, ...notIgnoredLinked].map((d) => `:(exclude,top,literal)${d}`);
    gitExec(wt, ["add", "-A", "--", ".", ...excludes]);

    const patch = redact(gitExec(wt, ["diff", "--cached", "--binary", isolationState.baseTree]));
    const numstat = gitExec(wt, ["diff", "--cached", "--numstat", "-z", "--no-renames", isolationState.baseTree])
      .split("\0")
      .filter(Boolean);
    const names = gitExec(wt, ["diff", "--cached", "--name-status", "-z", "--no-renames", isolationState.baseTree])
      .split("\0")
      .filter(Boolean);
    const statusMap = new Map();
    for (let i = 0; i < names.length; i += 2) {
      statusMap.set(names[i + 1], names[i]);
    }
    const changedFiles = numstat.map((line) => {
      const [addStr, delStr, rawPath] = line.split("\t");
      const path = relSub && rawPath.startsWith(relSub) ? rawPath.slice(relSub.length) : rawPath;
      return {
        status: statusMap.get(rawPath) || "M",
        path: normalizeRelPath(path),
        add: Number(addStr) || 0,
        del: Number(delStr) || 0,
      };
    });
    const scopeViolations = changedFiles.filter((f) => !isPathInScope(f.path, scopeFiles)).map((f) => f.path);
    const protectedViolations = changedFiles
      .filter((f) => isProtectedPath(f.path, allowedProtected))
      .map((f) => f.path);

    return { changedFiles, patch, scopeViolations, protectedViolations };
  }

  // Snapshot diff
  const workDir = isolationState.isolatedPath;
  const baseline = isolationState.baselineHashes || {};
  const excludeSet = new Set([
    ...(config.snapshotExcludeDirs || []),
    ...(isolationState.linkedRel || []),
    ".git",
    ...(isolationState.hadCommandCodeDir ? [] : [".commandcode"]),
  ]);
  const currentMap = walkFiles(workDir, excludeSet);
  const allPaths = new Set([...Object.keys(baseline), ...currentMap.keys()]);
  const changedFiles = [];
  const patches = [];

  for (const rel of [...allPaths].sort()) {
    const baseMeta = baseline[rel];
    const curMeta = currentMap.get(rel);
    if (!baseMeta && curMeta) {
      const afterBuf = readFileSync(join(workDir, rel));
      const { add, del } = countLineDelta(null, afterBuf);
      changedFiles.push({ status: "A", path: rel, add, del });
      patches.push(unifiedFileDiff(rel, null, afterBuf));
    } else if (baseMeta && !curMeta) {
      const origLive = join(isolationState.workspaceRoot, rel);
      const beforeBuf = existsSync(origLive) ? readFileSync(origLive) : Buffer.from("");
      const { add, del } = countLineDelta(beforeBuf, null);
      changedFiles.push({ status: "D", path: rel, add, del });
      patches.push(unifiedFileDiff(rel, beforeBuf, null));
    } else if (baseMeta && curMeta && baseMeta.sha256 !== curMeta.sha256) {
      const afterBuf = readFileSync(join(workDir, rel));
      const origLive = join(isolationState.workspaceRoot, rel);
      const beforeBuf = existsSync(origLive) ? readFileSync(origLive) : Buffer.from("");
      const { add, del } = countLineDelta(beforeBuf, afterBuf);
      changedFiles.push({ status: "M", path: rel, add, del });
      patches.push(unifiedFileDiff(rel, beforeBuf, afterBuf));
    }
  }

  const scopeViolations = changedFiles.filter((f) => !isPathInScope(f.path, scopeFiles)).map((f) => f.path);
  const protectedViolations = changedFiles
    .filter((f) => isProtectedPath(f.path, allowedProtected))
    .map((f) => f.path);

  return {
    changedFiles,
    patch: redact(patches.filter(Boolean).join("\n")),
    scopeViolations,
    protectedViolations,
  };
}

/**
 * Checks whether two path sets overlap (exact match or directory prefix overlap, or wildcard "*").
 */
export function findOverlappingPaths(pathsA = [], pathsB = []) {
  const normA = pathsA.map(normalizeRelPath).filter(Boolean);
  const normB = pathsB.map(normalizeRelPath).filter(Boolean);
  if (normA.length === 0 || normB.length === 0) {
    // Empty means whole-workspace scope; treat as potential overlap only with other write tasks
    return ["*"];
  }
  const overlaps = new Set();
  for (const a of normA) {
    for (const b of normB) {
      if (a === b || a.startsWith(b + "/") || b.startsWith(a + "/")) {
        overlaps.add(a.length >= b.length ? a : b);
      }
    }
  }
  return [...overlaps];
}

export async function acquireFileOwnership(workspaceRoot, dataDir, taskId, files = [], allowOverlap = false) {
  return withProjectLock(workspaceRoot, dataDir, (projDir) => {
    const file = join(projDir, "ownership.json");
    const owners = readJsonSafe(file, {});
    const conflicts = [];
    for (const [otherTaskId, entry] of Object.entries(owners)) {
      if (otherTaskId === taskId) continue;
      if (entry.pid && !isPidAlive(entry.pid) && entry.state === "running") {
        // Stale running lock from dead process
        delete owners[otherTaskId];
        continue;
      }
      const overlap = findOverlappingPaths(files, entry.files || []);
      if (overlap.length > 0) {
        conflicts.push({ taskId: otherTaskId, files: overlap, state: entry.state });
      }
    }
    if (conflicts.length > 0 && !allowOverlap) {
      return { ok: false, conflicts };
    }
    owners[taskId] = {
      taskId,
      files: files.map(normalizeRelPath).filter(Boolean),
      state: "running",
      pid: process.pid,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(file, owners);
    return { ok: true, conflicts };
  });
}

export async function updateFileOwnershipState(workspaceRoot, dataDir, taskId, updates) {
  return withProjectLock(workspaceRoot, dataDir, (projDir) => {
    const file = join(projDir, "ownership.json");
    const owners = readJsonSafe(file, {});
    if (!owners[taskId]) return;
    owners[taskId] = { ...owners[taskId], ...updates, updatedAt: new Date().toISOString() };
    writeJsonAtomic(file, owners);
  });
}

export async function releaseFileOwnership(workspaceRoot, dataDir, taskId) {
  return withProjectLock(workspaceRoot, dataDir, (projDir) => {
    const file = join(projDir, "ownership.json");
    const owners = readJsonSafe(file, {});
    if (taskId in owners) {
      delete owners[taskId];
      writeJsonAtomic(file, owners);
    }
  });
}

/**
 * Captures baseline file hashes for target files in the live workspace before a task starts
 * (used for pre-land conflict detection in both git-worktree and snapshot modes).
 */
export function snapshotLiveBaselines(workspaceRoot, isolationState, config = {}) {
  if (isolationState.mode === "snapshot") {
    return isolationState.baselineHashes || {};
  }
  const root = resolve(workspaceRoot);
  const excludeSet = new Set([
    ".git",
    ".commandcode",
    ...(config.snapshotExcludeDirs || []),
    ...(isolationState.linkedRel || []),
  ]);
  const map = walkFiles(root, excludeSet);
  const obj = {};
  for (const [k, v] of map.entries()) obj[k] = v;
  return obj;
}

/**
 * Safely lands isolated task changes into `workspaceRoot` with conflict detection and pre-apply backup.
 */
export async function applyIsolatedChanges({
  taskId,
  workspaceRoot,
  dataDir,
  isolationState,
  changedFiles,
  liveBaselineHashes = {},
  config = {},
  allowProtectedOverride = false,
}) {
  const root = resolve(workspaceRoot);
  if (isolationState.mode === "none") {
    return { ok: true, landed: false, note: "Isolation mode is 'none'; changes were already in workspace." };
  }
  if (!changedFiles || changedFiles.length === 0) {
    return { ok: true, landed: true, appliedCount: 0, backupId: null, note: "No file changes to apply." };
  }

  return withProjectLock(root, dataDir, (projDir) => {
    const allowedProtected = config.allowedProtectedFiles || [];
    const conflicts = [];
    const protectedHits = [];

    for (const f of changedFiles) {
      assertInsideRoot(root, f.path);
      if (!allowProtectedOverride && isProtectedPath(f.path, allowedProtected)) {
        protectedHits.push(f.path);
      }
      const liveAbs = join(root, f.path);
      const currentMeta = hashFileIfExists(liveAbs);
      const baseMeta = liveBaselineHashes[f.path] || null;
      if (f.status === "A") {
        if (currentMeta && (!baseMeta || currentMeta.sha256 !== baseMeta.sha256)) {
          conflicts.push({ path: f.path, reason: "Target file already exists with unexpected content" });
        }
      } else {
        if (!baseMeta && currentMeta) {
          conflicts.push({ path: f.path, reason: "Target file did not exist at baseline" });
        } else if (baseMeta && (!currentMeta || currentMeta.sha256 !== baseMeta.sha256)) {
          conflicts.push({ path: f.path, reason: "Target file was modified externally since task started" });
        }
      }
    }

    if (protectedHits.length > 0) {
      return {
        ok: false,
        errorCode: "PROTECTED_PATH_VIOLATION",
        message: `Refused to overwrite protected paths: ${protectedHits.join(", ")}`,
        protectedPaths: protectedHits,
      };
    }

    if (conflicts.length > 0) {
      return {
        ok: false,
        errorCode: "CONFLICT",
        message: `Conflict detected on ${conflicts.length} file(s); live workspace left untouched.`,
        conflicts,
      };
    }

    // Create pre-apply backup
    const backupId = `bk_${taskId}_${Date.now()}`;
    const backupDir = join(projDir, "backups", backupId);
    const backupFilesDir = join(backupDir, "files");
    mkdirSync(backupFilesDir, { recursive: true });
    const manifestEntries = [];

    for (const f of changedFiles) {
      const liveAbs = join(root, f.path);
      const existedBefore = existsSync(liveAbs);
      let originalMode = null;
      if (existedBefore) {
        originalMode = statSync(liveAbs).mode & 0o777;
        const bakDst = join(backupFilesDir, f.path);
        mkdirSync(dirname(bakDst), { recursive: true });
        copyFileSync(liveAbs, bakDst);
      }
      manifestEntries.push({ path: f.path, status: f.status, existedBefore, originalMode });
    }
    writeJsonAtomic(join(backupDir, "manifest.json"), {
      backupId,
      taskId,
      workspaceRoot: root,
      createdAt: new Date().toISOString(),
      entries: manifestEntries,
    });

    // Apply changes from isolatedPath
    const srcRoot = isolationState.isolatedPath;
    for (const f of changedFiles) {
      const liveAbs = join(root, f.path);
      const isoAbs = join(srcRoot, f.path);
      if (f.status === "D") {
        rmSync(liveAbs, { force: true });
      } else {
        mkdirSync(dirname(liveAbs), { recursive: true });
        copyFileSync(isoAbs, liveAbs);
        const mode = statSync(isoAbs).mode & 0o777;
        chmodSync(liveAbs, mode);
      }
    }

    return {
      ok: true,
      landed: true,
      appliedCount: changedFiles.length,
      backupId,
      backupDir,
      appliedFiles: changedFiles.map((f) => f.path),
    };
  });
}

/**
 * Restores a pre-land backup cleanly.
 */
export async function rollbackBackup({ workspaceRoot, dataDir, backupId }) {
  const root = resolve(workspaceRoot);
  return withProjectLock(root, dataDir, (projDir) => {
    const backupDir = join(projDir, "backups", backupId);
    const manifest = readJsonSafe(join(backupDir, "manifest.json"));
    if (!manifest) {
      throw new Error(`Backup "${backupId}" not found under ${projDir}`);
    }
    for (const entry of manifest.entries || []) {
      const { abs } = assertInsideRoot(root, entry.path);
      if (!entry.existedBefore) {
        rmSync(abs, { force: true });
      } else {
        const bakSrc = join(backupDir, "files", entry.path);
        mkdirSync(dirname(abs), { recursive: true });
        copyFileSync(bakSrc, abs);
        if (entry.originalMode !== null && entry.originalMode !== undefined) {
          chmodSync(abs, entry.originalMode);
        }
      }
    }
    return {
      ok: true,
      restoredBackupId: backupId,
      restoredCount: (manifest.entries || []).length,
    };
  });
}

/**
 * Removes an isolated workspace safely after unlinking shared dependency symlinks.
 */
export function cleanupIsolation(isolationState) {
  if (!isolationState || isolationState.mode === "none") return;
  removeTrackedLinks(isolationState.links || []);
  if (isolationState.mode === "git-worktree" && isolationState.worktreeRoot) {
    try {
      gitExec(isolationState.gitToplevel, ["worktree", "remove", "--force", isolationState.worktreeRoot]);
    } catch {
      rmSync(isolationState.worktreeRoot, { recursive: true, force: true });
      gitSpawn(isolationState.gitToplevel, ["worktree", "prune"]);
    }
  } else if (isolationState.mode === "snapshot" && isolationState.snapshotDir) {
    rmSync(isolationState.snapshotDir, { recursive: true, force: true });
  }
}
