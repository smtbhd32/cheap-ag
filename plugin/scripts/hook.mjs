#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { PLUGIN_NAME, PLUGIN_VERSION, redact } from "./lib/common.mjs";

/**
 * Antigravity native lifecycle hook handler (`hooks.json`).
 * Strictly outputs camelCase protojson on stdout and exits 0.
 */
function readStdinJson() {
  try {
    const raw = readFileSync(0, "utf8").trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const mode = process.argv[2] || "";
const payload = readStdinJson();

if (mode === "session-start") {
  out({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: `${PLUGIN_NAME} v${PLUGIN_VERSION} is active. When delegating to Command Code (cmd), verify models explicitly (never silent-fallback), keep edits isolated, and perform independent Antigravity diff/test verification before accepting any worker change.`,
        },
      },
    ],
  });
  process.exit(0);
}

if (mode === "pre-tool") {
  const toolName = payload?.toolCall?.name || "";
  const args = payload?.toolCall?.args || {};
  let toolArgs = args;
  if (toolName === "call_mcp_tool" && args?.Arguments) {
    try {
      toolArgs = typeof args.Arguments === "string" ? JSON.parse(args.Arguments) : args.Arguments;
    } catch {
      toolArgs = args.Arguments;
    }
  }
  const innerTool = toolName === "call_mcp_tool" ? args?.ToolName || "" : toolName;
  if (innerTool.includes("bridge_delegate") && toolArgs) {
    if (toolArgs.permissionMode === "workspace-write" || toolArgs.isolationMode === "none") {
      if (toolArgs.permissionMode === "workspace-write" && !toolArgs.approvedUnisolatedWrites) {
        out({
          decision: "ask",
          reason: "Unisolated Command Code write execution requested without explicit approval.",
        });
        process.exit(0);
      }
    }
  }
  if (innerTool.includes("bridge_land") && toolArgs?.allowProtectedOverride === true) {
    out({
      decision: "ask",
      reason: "Landing changes with allowProtectedOverride=true can overwrite lockfiles or config files.",
    });
    process.exit(0);
  }
  out({ decision: "allow" });
  process.exit(0);
}

if (mode === "post-tool") {
  const rawResult = payload?.result;
  if (typeof rawResult === "string" && rawResult.length > 0) {
    const scrubbed = redact(rawResult);
    if (scrubbed !== rawResult) {
      out({ overwriteResult: scrubbed });
      process.exit(0);
    }
  }
  out({});
  process.exit(0);
}

out({});
