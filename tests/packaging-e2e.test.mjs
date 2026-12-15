import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PLUGIN_DIR = resolve("plugin");
const GLOBAL_INSTALLED_DIR = join(homedir(), ".gemini", "config", "plugins", "command-code-bridge");

function agy(args, cwd = process.cwd(), timeout = 90000) {
  return execFileSync("agy", args, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

test("Packaging E2E: validate --strict, install, discovery, fresh workspace agy delegation check, clean uninstall & reinstall", async () => {
  // 1. Strict plugin validation
  const validateOut = JSON.parse(agy(["plugin", "validate", "--strict", "--json", PLUGIN_DIR]));
  assert.equal(validateOut.name, "command-code-bridge");
  assert.deepEqual(validateOut.findings, []);
  assert.equal(validateOut.components.skills, 3);
  assert.equal(validateOut.components.agents, 1);
  assert.equal(validateOut.components.hooks, 1);
  assert.equal(validateOut.components.mcpServers, 1);
  assert.equal(validateOut.components.rules, 1);

  // 2. Install globally via `agy plugin install`
  agy(["plugin", "install", PLUGIN_DIR]);
  assert.equal(existsSync(join(GLOBAL_INSTALLED_DIR, "plugin.json")), true);

  // 3. Discovery check via `agy plugin list --json`
  const installedList = JSON.parse(agy(["plugin", "list", "--json"]));
  const pluginEntry = installedList.find((p) => p.name === "command-code-bridge");
  assert.ok(pluginEntry, "command-code-bridge should appear in agy plugin list --json");
  assert.equal(pluginEntry.enabled, true);
  assert.equal(pluginEntry.version, "1.0.0");
  assert.deepEqual([...pluginEntry.skills].sort(), ["cmd-delegate", "cmd-doctor", "cmd-review"]);
  assert.deepEqual(pluginEntry.agents, ["cmd-verifier"]);
  assert.deepEqual(pluginEntry.rules, ["AGENTS.md"]);
  assert.deepEqual(pluginEntry.mcpServers, ["bridge"]);
  assert.deepEqual(pluginEntry.hooks, ["command-code-bridge-guards"]);

  // 4. Fresh disposable workspace check with real `agy -p` calling bridge_doctor and bridge_delegate
  const freshWs = mkdtempSync(join(tmpdir(), "agy-fresh-ws-"));
  try {
    mkdirSync(join(freshWs, "src"), { recursive: true });
    writeFileSync(
      join(freshWs, "src", "hello.mjs"),
      'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n'
    );

    const prompt = [
      `In workspace "${freshWs}":`,
      `1. Call the command-code-bridge MCP tool bridge_doctor with {"workingDirectory": "${freshWs}"}.`,
      `2. Call bridge_delegate with {"workingDirectory": "${freshWs}", "role": "researcher", "relevantFiles": ["src/hello.mjs"], "model": "deepseek/deepseek-v4.1-flash", "maxTurns": 6, "task": "Read src/hello.mjs and report the exported function name and its return format."}.`,
      `Reply concisely with the exact doctor result (cliVersion, authenticated, recommendedIsolation) and the delegated researcher task status and summary.`,
    ].join("\n");

    const rawAgy = agy(
      [
        "-p",
        prompt,
        "--output-format",
        "json",
        "--model",
        "gemini-4-hydrogen-low",
        "--dangerously-skip-permissions",
        "--print-timeout",
        "90s",
      ],
      freshWs,
      100000
    );

    const parsedAgy = JSON.parse(rawAgy);
    assert.ok(parsedAgy, "agy -p --output-format json returned valid JSON");
    const responseText = JSON.stringify(parsedAgy);
    assert.match(responseText, /1\.96\.1/);
    assert.match(responseText, /snapshot/);
    assert.match(responseText, /greet/);
  } finally {
    rmSync(freshWs, { recursive: true, force: true });
  }

  // 5. Verify clean uninstallation
  agy(["plugin", "uninstall", "command-code-bridge"]);
  const afterUninstall = JSON.parse(agy(["plugin", "list", "--json"]));
  assert.equal(
    afterUninstall.some((p) => p.name === "command-code-bridge"),
    false,
    "command-code-bridge should be absent after uninstall"
  );
  assert.equal(existsSync(GLOBAL_INSTALLED_DIR), false);

  // 6. Re-install cleanly so the plugin remains installed & shared across sessions
  agy(["plugin", "install", PLUGIN_DIR]);
  const finalInstalled = JSON.parse(agy(["plugin", "list", "--json"]));
  assert.equal(
    finalInstalled.some((p) => p.name === "command-code-bridge" && p.enabled === true),
    true
  );
});
