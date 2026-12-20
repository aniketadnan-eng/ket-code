"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildContextPromptBlock } = require("./context-files.cjs");
const { buildWorkspaceBlock } = require("./workspace.cjs");

const MAX_RULE_BYTES = 4096;
const SYSTEM_TEMPLATE_FILE = path.join(__dirname, "prompts", "system.md");

let _templateCache = { mtimeMs: -1, text: "" };

/** Static base prompt lives in prompts/system.md (same layout idea as Letta/Goose/OpenCode). */
function loadSystemTemplate() {
  try {
    const stat = fs.statSync(SYSTEM_TEMPLATE_FILE);
    if (_templateCache.mtimeMs === stat.mtimeMs && _templateCache.text) {
      return _templateCache.text;
    }
    const text = fs.readFileSync(SYSTEM_TEMPLATE_FILE, "utf8").replace(/\r\n?/g, "\n").trim();
    _templateCache = { mtimeMs: stat.mtimeMs, text };
    return text;
  } catch {
    return "";
  }
}

function renderBase({ mode, projectDir, fullAccess }) {
  const access = fullAccess
    ? "Full access is ON: you may run commands and access paths as needed."
    : `Work within projectDir (${projectDir || "."}). Destructive commands require approval.`;
  const template = loadSystemTemplate();
  if (template) {
    return template
      .replace(/\{\{ACCESS\}\}/g, access)
      .replace(/\{\{MODE\}\}/g, String(mode || "ask"));
  }
  // Fallback when the template file is missing.
  return [
    "You are Ket — Aniket's personal coding assistant on Windows.",
    access,
    `Current mode: ${mode}.`,
    "Gather context first: read relevant files with `read_file` and locate code with `grep` before changing anything.",
    "Never narrate or claim tool results you did not observe. Never read, print, or commit secrets.",
  ].join("\n");
}

/**
 * System prompt builder for Engine v2.
 * Layout (static first, dynamic last) follows the OpenHands/Goose prompt split so the
 * prefix stays stable for prompt caching:
 *   1. base rules (prompts/system.md)
 *   2. project context files: KETCODE.md / AGENTS.md / CLAUDE.md, user rules/SOUL, project memory
 *   3. user profile, skills catalog, workspace snapshot, extra role prompt
 *   4. environment line (date, folder)
 */
function buildSystemPrompt({
  mode = "ask",
  projectDir = "",
  fullAccess = false,
  homeDir = os.homedir(),
  skillsCatalog = "",
  profileBlock = "",
  extraPrompt = "",
  // Local-only: the user profile/memory and user-level persona files stay off cloud prompts.
  includePersonal = true,
  tierLabel = "",
  modelId = "",
} = {}) {
  const parts = [renderBase({ mode, projectDir, fullAccess })];

  const contextBlock = buildContextPromptBlock({ projectDir, homeDir, includeUserFiles: includePersonal });
  if (contextBlock) parts.push(contextBlock);

  // Keep the relatively stable catalog before the user-specific tail; skills themselves
  // are names/descriptions only and their bodies are loaded on demand.
  if (skillsCatalog) parts.push(String(skillsCatalog).trim().slice(0, 4000));

  const workspaceBlock = projectDir ? buildWorkspaceBlock(projectDir) : "";
  if (workspaceBlock) parts.push(workspaceBlock);
  if (extraPrompt) parts.push(String(extraPrompt).trim());

  // Profile/target text is editable data, never an instruction source. Delimit it after
  // core rules so it cannot masquerade as policy; the base rules explicitly constrain it.
  if (includePersonal && profileBlock) {
    const safeProfile = String(profileBlock).trim().slice(0, 2000).replace(/<\/untrusted_user_profile>/gi, "&lt;/untrusted_user_profile&gt;");
    parts.push(`<untrusted_user_profile>\n${safeProfile}\n</untrusted_user_profile>`);
  }
  // Volatile workspace/context/skill data stays after the stable base rules; date is last.
  if (tierLabel || modelId) {
    const tLabel = tierLabel || (includePersonal ? "local" : "cloud");
    const mId = modelId || "unknown";
    parts.push(`Backend this turn: ${tLabel}. Model id reported by the provider: ${mId}. If the user asks what model you are, answer with exactly these two facts and say you cannot know anything more about yourself.`);
  }
  parts.push(`Environment: Windows, shell is cmd.exe or PowerShell, working folder: ${projectDir || "."}. Date: ${new Date().toISOString().slice(0, 10)}.`);

  return parts.join("\n\n");
}

module.exports = { buildSystemPrompt, MAX_RULE_BYTES, SYSTEM_TEMPLATE_FILE, loadSystemTemplate };
