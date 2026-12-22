"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildContextPromptBlock } = require("./context-files.cjs");
const { buildWorkspaceBlock } = require("./workspace.cjs");

const MAX_RULE_BYTES = 4096;
const SYSTEM_TEMPLATE_FILE = path.join(__dirname, "prompts", "system.md");

let _templateCache = { mtimeMs: -1, text: "" };
// Per-input prompt memo: repeated turns in the same session/workspace rebuild the same
// string; caching avoids re-reading context files and keeps the prefix byte-identical.
const _promptCache = new Map();
const PROMPT_CACHE_MAX = 32;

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

const crypto = require("node:crypto");

const PREFIX_HASH_CHARS = 1000;

function promptPrefixHash(prompt, n = PREFIX_HASH_CHARS) {
  const s = String(prompt || "").slice(0, n);
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 12);
}

/**
 * System prompt builder for Engine v2.
 * Layout (static first, dynamic last) keeps the prefix byte-stable for local prompt caching:
 *   1. base rules (prompts/system.md) — NO projectDir, NO timestamps, NO dynamic values
 *   2. skills catalog (capped; static across turns in a session)
 *   3. project context files: KETCODE.md / AGENTS.md / CLAUDE.md, user rules/SOUL, project memory
 *   4. workspace snapshot, extra role prompt (lessons, small-model mode)
 *   5. user profile (local only)
 *   6. backend/model line + environment line (date, folder) — strictly last
 */
function buildSystemPrompt({
  mode = "ask",
  projectDir = "",
  fullAccess = false,
  homeDir = os.homedir(),
  skillsCatalog = "",
  skillsCatalogCap = 8000,
  profileBlock = "",
  extraPrompt = "",
  // Local-only: the user profile/memory and user-level persona files stay off cloud prompts.
  includePersonal = true,
  tierLabel = "",
  modelId = "",
} = {}) {
  const cacheKey = JSON.stringify([
    mode, projectDir, homeDir, fullAccess, skillsCatalog, skillsCatalogCap,
    profileBlock, extraPrompt, includePersonal, tierLabel, modelId,
    new Date().toISOString().slice(0, 10),
  ]);
  const cached = _promptCache.get(cacheKey);
  if (cached !== undefined) return cached;

  // Static base rules first (keep projectDir out of the static prefix when fullAccess is on).
  const parts = [renderBase({ mode, projectDir: "", fullAccess })];

  // Stable catalog right after static instructions.
  const cap = Number.isFinite(Number(skillsCatalogCap)) && Number(skillsCatalogCap) > 0 ? Math.floor(Number(skillsCatalogCap)) : 8000;
  if (skillsCatalog) parts.push(String(skillsCatalog).trim().slice(0, cap));

  // Dynamic / per-project / per-turn blocks follow the static prefix.
  const contextBlock = buildContextPromptBlock({ projectDir, homeDir, includeUserFiles: includePersonal });
  if (contextBlock) parts.push(contextBlock);

  const workspaceBlock = projectDir ? buildWorkspaceBlock(projectDir) : "";
  if (workspaceBlock) parts.push(workspaceBlock);
  if (extraPrompt) parts.push(String(extraPrompt).trim());

  // Profile/target text is editable data, never an instruction source. Delimit it after
  // core rules so it cannot masquerade as policy; the base rules explicitly constrain it.
  if (includePersonal && profileBlock) {
    const safeProfile = String(profileBlock).trim().slice(0, 2000).replace(/<\/untrusted_user_profile>/gi, "&lt;/untrusted_user_profile&gt;");
    parts.push(`<untrusted_user_profile>\n${safeProfile}\n</untrusted_user_profile>`);
  }
  // Volatile backend/model and environment/date line strictly last (no seconds).
  if (tierLabel || modelId) {
    const tLabel = tierLabel || (includePersonal ? "local" : "cloud");
    const mId = modelId || "unknown";
    parts.push(`Backend this turn: ${tLabel}. Model id reported by the provider: ${mId}. If the user asks what model you are, answer with exactly these two facts and say you cannot know anything more about yourself.`);
  }
  parts.push(`Environment: Windows, shell is cmd.exe or PowerShell, working folder: ${projectDir || "."}. Date: ${new Date().toISOString().slice(0, 10)}.`);

  const built = parts.join("\n\n");
  if (_promptCache.size >= PROMPT_CACHE_MAX) {
    const firstKey = _promptCache.keys().next().value;
    _promptCache.delete(firstKey);
  }
  _promptCache.set(cacheKey, built);
  return built;
}

module.exports = { buildSystemPrompt, promptPrefixHash, PREFIX_HASH_CHARS, MAX_RULE_BYTES, SYSTEM_TEMPLATE_FILE, loadSystemTemplate };
