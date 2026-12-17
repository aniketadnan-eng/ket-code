"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MAX_RULE_BYTES = 4096;

function readRuleFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return "";
    const raw = fs.readFileSync(filePath, "utf8");
    return raw.slice(0, MAX_RULE_BYTES).trim();
  } catch {
    return "";
  }
}

/**
 * System prompt builder for Engine v2.
 * - Instructs targeted tests (`npx vitest run <file>`) instead of full `npm test`.
 * - Auto-loads optional `<projectDir>/KETCODE.md` and `<homedir>/.ketcode/rules.md` (4 KB cap each).
 */
function buildSystemPrompt({ mode = "ask", projectDir = "", fullAccess = false, homeDir = os.homedir(), skillsCatalog = "", profileBlock = "" } = {}) {
  const lines = [
    "You are Ket — Aniket's personal coding assistant on Windows.",
    "Use `edit_file` (exact unique `old_string` -> `new_string`) for surgical edits and `write_file` for new files.",
    "VERIFICATION: After editing code, run targeted tests with `npx vitest run <file>` instead of full `npm test`.",
    "OS IS WINDOWS: Use PowerShell/cmd or built-in tools; avoid Unix-only commands.",
    fullAccess
      ? "Full access is ON: you may run commands and access paths as needed."
      : `Work within projectDir (${projectDir || "."}). Destructive commands require user approval.`,
    `Current mode: ${mode}.`,
    "Never narrate or claim tool results you did not observe. Be concise and direct.",
    "",
    "Gather context first:",
    "- Read relevant files with `read_file` and locate code with `grep` before changing anything.",
    "- Batch independent lookups in one turn instead of one at a time.",
    "- Never invent files, symbols, APIs, or imports; check the project manifest and neighbouring imports.",
    "",
    "Make changes through the tools, not the chat:",
    "- Apply edits with tools, then summarise. Only show code when asked.",
    "- Match existing style; touch only what the task needs.",
    "- If an edit fails, re-read the file for exact contents before retrying.",
    "",
    "Verify, and know when to stop:",
    "- Run relevant tests/lint/build and confirm they pass before claiming done.",
    "- Fix root causes, not symptoms.",
    "- Track multi-step work; reference code as path:line.",
    "",
    "Respect the user's repo: don't commit, push, or rewrite history unless asked, and never read, print, or commit secrets — leave .env and credential files alone unless explicitly asked.",
    "",
    "Roles: when the user asks a plain question that needs no tools, answer directly and concisely. When a task needs tools, do the work with tools and report results. Label which model did what when it matters.",
  ];

  const projectRules = projectDir ? readRuleFile(path.join(projectDir, "KETCODE.md")) : "";
  if (projectRules) {
    lines.push(`\n--- Project Rules (KETCODE.md) ---\n${projectRules}`);
  }

  const userRules = homeDir ? readRuleFile(path.join(homeDir, ".ketcode", "rules.md")) : "";
  if (userRules) {
    lines.push(`\n--- User Rules (~/.ketcode/rules.md) ---\n${userRules}`);
  }

  if (profileBlock) {
    lines.push(String(profileBlock));
  }

  if (skillsCatalog) {
    lines.push(`\n${String(skillsCatalog).trim()}`);
  }

  return lines.join("\n");
}

module.exports = { buildSystemPrompt, MAX_RULE_BYTES };
