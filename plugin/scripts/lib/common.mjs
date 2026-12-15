import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const PLUGIN_NAME = "command-code-bridge";
export const PLUGIN_VERSION = "1.0.0";

export const DEFAULT_CONFIG = {
  allowGit: true,
  isolationMode: "auto", // "auto" | "git-worktree" | "snapshot" | "none"
  allowUnisolatedWrites: false,
  defaultModel: null, // null -> use cmd's configured model; never silently fall back
  defaultEffort: null,
  defaultMaxTurns: 30,
  defaultTimeoutSeconds: 300,
  defaultMaxRetries: 2,
  maxConcurrentTasks: 3,
  modelCacheTtlMs: 5 * 60 * 1000,
  linkDirs: ["node_modules", ".venv", "venv", "vendor", ".pnpm-store"],
  snapshotExcludeDirs: [
    ".git",
    ".hg",
    ".svn",
    ".commandcode",
    ".agy-cmd-bridge",
    "dist",
    "build",
    "target",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".next",
    ".nuxt",
    "coverage",
  ],
  allowedProtectedFiles: [],
};

export const PROTECTED_FILES = [
  ".git",
  ".git/**",
  ".env",
  ".env.*",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
  "cmd-bridge.config.json",
  ".agents/cmd-bridge.json",
  ".agents/hooks.json",
  ".agents/mcp_config.json",
];

const READABLE_ENV_EXAMPLES = new Set([".env.example", ".env.sample", ".env.template"]);

/**
 * Redacts API keys, bearer tokens, and secret-like assignments before persistence or display.
 */
export function redact(text) {
  if (typeof text !== "string" || !text) return "";
  return text
    .replace(/\b(?:sk-|ci_live_|ghp_|gho_|github_pat_|AIza)[A-Za-z0-9_-]{12,}/g, "[REDACTED]")
    .replace(/(Authorization\s*:\s*Bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
    .replace(/\b(COMMAND_CODE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|OPENROUTER_API_KEY)\s*=\s*([^\s"']+)/gi, "$1=[REDACTED]");
}

/**
 * Resolves the persistent writable data directory outside user workspaces.
 */
export function resolveDataDir(explicitDir) {
  if (explicitDir) return resolve(explicitDir);
  if (process.env.CMD_BRIDGE_DATA_DIR) return resolve(process.env.CMD_BRIDGE_DATA_DIR);
  if (process.env.PLUGIN_DATA) return resolve(process.env.PLUGIN_DATA);
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), ".gemini", "antigravity", "plugin_data");
  return join(xdgData, PLUGIN_NAME);
}

/**
 * Computes a stable short identifier for a workspace directory.
 */
export function workspaceKey(workspaceRoot) {
  const canonical = resolve(workspaceRoot);
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 12);
  const base = canonical.split(sep).filter(Boolean).pop() || "root";
  const safeBase = base.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
  return `${safeBase}-${hash}`;
}

export function projectDataDir(workspaceRoot, dataDir) {
  const dir = join(resolveDataDir(dataDir), "projects", workspaceKey(workspaceRoot));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Loads optional project configuration from `cmd-bridge.config.json` or `.agents/cmd-bridge.json`.
 */
export function loadWorkspaceConfig(workspaceRoot) {
  const root = resolve(workspaceRoot);
  const candidates = [
    join(root, "cmd-bridge.config.json"),
    join(root, ".agents", "cmd-bridge.json"),
  ];
  let merged = { ...DEFAULT_CONFIG };
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        merged = { ...merged, ...parsed };
      }
    } catch (err) {
      throw new Error(`Invalid bridge config in ${file}: ${err.message}`);
    }
  }
  return merged;
}

/**
 * Writes text atomically via a temp file + rename to prevent partial reads.
 */
export function writeTextAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

export function writeJsonAtomic(filePath, value) {
  writeTextAtomic(filePath, JSON.stringify(value, null, 2) + "\n");
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function normalizeRelPath(relPath) {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * Ensures `targetPath` resolves cleanly inside `rootDir` without `..` traversal.
 */
export function assertInsideRoot(rootDir, targetPath) {
  const root = resolve(rootDir);
  const abs = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
  const rel = relative(root, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Path escapes workspace root: ${targetPath}`);
  }
  return { abs, rel: normalizeRelPath(rel) };
}

/**
 * Returns true if `relPath` matches a protected path (unless explicitly allowed).
 */
export function isProtectedPath(relPath, allowedProtected = []) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return true;
  if (allowedProtected.map(normalizeRelPath).includes(norm)) return false;
  const base = norm.split("/").pop() || "";
  if (READABLE_ENV_EXAMPLES.has(base)) return false;
  if (norm === ".git" || norm.startsWith(".git/") || norm.includes("/.git/")) return true;
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (norm.startsWith(".commandcode/") || norm === ".commandcode") return true;
  for (const p of PROTECTED_FILES) {
    if (p.endsWith("/**")) {
      const prefix = p.slice(0, -3);
      if (norm === prefix || norm.startsWith(prefix + "/")) return true;
    } else if (p === ".env.*") {
      continue;
    } else if (norm === p || base === p) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a process ID is currently alive.
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Best-effort termination of a process group on POSIX (falls back to single pid).
 */
export function killProcessGroup(pid, signal = "SIGTERM") {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // process already gone
    }
  }
}

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}
