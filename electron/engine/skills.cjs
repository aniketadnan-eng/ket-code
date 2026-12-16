"use strict";

/**
 * Skill loader for Engine v2.
 *
 * Scans personal (~/.ketcode/skills/<name>/SKILL.md) and workspace
 * (<workspace>/.ketcode/skills/<name>/SKILL.md) folders. The format follows the
 * Agent Skills spec (agentskills.io): YAML frontmatter with `name` and `description`,
 * followed by the Markdown body. Unknown frontmatter keys are ignored.
 * Workspace skills override personal skills with the same name.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SKILL_FILE = "SKILL.md";
const MAX_NAME_CHARS = 64;
const MAX_DESCRIPTION_CHARS = 1024;
const MAX_HELPER_FILES = 50;
const MAX_BODY_CHARS = 16000;
const MAX_CATALOG_SKILLS = 30;
const MAX_CATALOG_CHARS = 6000;
const MAX_CATALOG_DESC = 200;
const VALID_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function normalizeNewlines(text) {
  return String(text ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n");
}

function firstParagraph(text) {
  const t = normalizeNewlines(text).trim();
  if (!t) return "";
  const para = t.split(/\n\s*\n/)[0] || "";
  return para.replace(/\s+/g, " ").trim();
}

function unquote(value) {
  const v = String(value ?? "").trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}

/**
 * Parse YAML-ish frontmatter. Returns { error } for malformed input, otherwise
 * { data, body, hasFrontmatter }.
 */
function parseFrontmatter(raw) {
  const text = normalizeNewlines(raw);
  const lines = text.split("\n");
  if (lines.length === 0 || lines[0].trim() !== "---") {
    return { hasFrontmatter: false, data: {}, body: text.trim() };
  }
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") {
      end = i;
      break;
    }
  }
  if (end < 0) return { error: "unclosed frontmatter" };

  const data = {};
  let currentKey = null;
  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (/^\s+/.test(line)) {
      if (currentKey) {
        const prev = data[currentKey] || "";
        data[currentKey] = prev ? `${prev} ${line.trim()}` : line.trim();
      }
      continue;
    }
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) return { error: `invalid frontmatter line: ${line.slice(0, 60)}` };
    currentKey = m[1].toLowerCase();
    data[currentKey] = unquote(m[2]);
  }

  const body = lines.slice(end + 1).join("\n").trim();
  return { hasFrontmatter: true, data, body };
}

/**
 * Parse one SKILL.md document. Never throws.
 * Returns { ok: true, skill } or { ok: false, error }.
 */
function parseSkill(raw, { folderName = "", dir = "", file = "", source = "personal" } = {}) {
  const parsed = parseFrontmatter(raw);
  if (parsed.error) return { ok: false, error: parsed.error };

  const data = parsed.data || {};
  const folder = String(folderName || path.basename(dir || "") || "").trim();
  const rawName = String(data.name || folder || "").trim();
  const name = rawName.toLowerCase();
  if (!name || name.length > MAX_NAME_CHARS || !VALID_NAME_RE.test(name)) {
    return { ok: false, error: `invalid skill name: ${rawName || "(empty)"}` };
  }

  const description = String(data.description || firstParagraph(parsed.body) || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DESCRIPTION_CHARS);
  if (!description) return { ok: false, error: "missing description" };

  return {
    ok: true,
    skill: {
      name,
      description,
      body: parsed.body,
      dir,
      file,
      source,
    },
  };
}

function listHelperFiles(dir) {
  const out = [];
  function walk(current, rel) {
    if (out.length >= MAX_HELPER_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of entries) {
      if (out.length >= MAX_HELPER_FILES) break;
      const nextRel = rel ? `${rel}/${d.name}` : d.name;
      const full = path.join(current, d.name);
      if (d.isDirectory()) {
        walk(full, nextRel);
      } else if (d.isFile() && nextRel !== SKILL_FILE) {
        out.push(nextRel);
      }
    }
  }
  walk(dir, "");
  return out;
}

function scanRoot(rootDir, source, byName, warn) {
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const d of entries) {
    if (!d.isDirectory()) continue;
    const folder = path.join(rootDir, d.name);
    const file = path.join(folder, SKILL_FILE);
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err && err.code !== "ENOENT") {
        warn(`[skills] skip ${file}: ${err.message || err}`);
      }
      continue;
    }
    const parsed = parseSkill(raw, { folderName: d.name, dir: folder, file, source });
    if (!parsed.ok) {
      warn(`[skills] skip ${file}: ${parsed.error}`);
      continue;
    }
    byName.set(parsed.skill.name, { ...parsed.skill, helperFiles: listHelperFiles(folder) });
  }
}

/**
 * Load all skills from personal and workspace folders. Never throws.
 * Workspace skills override personal skills on name clash.
 */
function loadSkills({ workspaceDir, projectDir, homeDir = os.homedir(), onWarning } = {}) {
  const warn =
    typeof onWarning === "function"
      ? onWarning
      : (msg) => {
          try {
            console.warn(msg);
          } catch {
            /* ignore */
          }
        };
  const workspace = workspaceDir || projectDir || "";
  const byName = new Map();
  if (homeDir) scanRoot(path.join(homeDir, ".ketcode", "skills"), "personal", byName, warn);
  if (workspace) scanRoot(path.join(workspace, ".ketcode", "skills"), "workspace", byName, warn);
  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function truncateText(text, max) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** One-line-per-skill catalog: "name: description", capped at 30 skills and ~6000 chars. */
function buildSkillCatalog(skills) {
  const list = (Array.isArray(skills) ? skills : [])
    .filter((s) => s && s.name)
    .slice()
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  if (!list.length) return "";
  const header = "--- Available Skills (call load_skill({name}) for full instructions) ---";
  const lines = [header];
  let total = header.length;
  for (const skill of list.slice(0, MAX_CATALOG_SKILLS)) {
    const desc = truncateText(
      String(skill.description || "").replace(/\s+/g, " ").trim(),
      MAX_CATALOG_DESC
    );
    const line = `${skill.name}: ${desc}`;
    if (total + 1 + line.length > MAX_CATALOG_CHARS) break;
    lines.push(line);
    total += 1 + line.length;
  }
  return lines.join("\n");
}

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "for", "of", "to", "in", "on", "at",
  "by", "with", "from", "as", "is", "are", "was", "were", "be", "been", "being", "it", "its",
  "this", "that", "these", "those", "i", "you", "he", "she", "we", "they", "me", "my", "your",
  "our", "their", "them", "us", "do", "does", "did", "have", "has", "had", "can", "could",
  "should", "would", "will", "shall", "may", "might", "must", "please", "just", "very", "so",
  "than", "too", "also", "into", "about", "over", "under", "after", "when", "use", "using",
  "used", "skill", "skills", "help", "helps", "task", "tasks",
]);
const SKILL_MATCH_THRESHOLD = 2;
const MAX_TURN_SKILLS = 2;

function tokenize(text) {
  const out = new Set();
  for (const tok of String(text ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)) {
    if (tok.length >= 2 && !STOP_WORDS.has(tok)) out.add(tok);
  }
  return out;
}

/**
 * Score skill name + description against the user message by lowercased token overlap.
 * Returns matches at or above the threshold, sorted by score then name.
 */
function matchSkills(userText, skills, { threshold = SKILL_MATCH_THRESHOLD } = {}) {
  const userTokens = tokenize(userText);
  if (!userTokens.size) return [];
  const out = [];
  for (const skill of Array.isArray(skills) ? skills : []) {
    if (!skill || !skill.name) continue;
    const skillTokens = tokenize(`${skill.name} ${skill.description || ""}`);
    const matched = [];
    for (const tok of skillTokens) {
      if (userTokens.has(tok)) matched.push(tok);
    }
    if (matched.length >= threshold) out.push({ skill, score: matched.length, matched });
  }
  out.sort((a, b) => b.score - a.score || String(a.skill.name).localeCompare(String(b.skill.name)));
  return out;
}

/** Parse a leading /skillname command. Unknown names leave the text unchanged. */
function parseSlashSkill(userText, skills) {
  const text = String(userText ?? "");
  const m = /^\s*\/([A-Za-z0-9][A-Za-z0-9._-]*)(?:[ \t]+|\r?\n|$)/.exec(text);
  if (!m) return { matched: null, text };
  const name = m[1].toLowerCase();
  const skill = (Array.isArray(skills) ? skills : []).find(
    (s) => s && String(s.name).toLowerCase() === name
  );
  if (!skill) return { matched: null, text };
  const rest = text.slice(m[0].length).replace(/^\s+/, "").trim();
  return { matched: skill, text: rest };
}

/** Build the load_skill tool result: body capped at ~16k chars plus helper file names. */
function buildSkillLoadResult(skill) {
  const rawBody = String(skill?.body ?? "");
  return {
    ok: true,
    name: skill.name,
    description: skill.description,
    body: truncateText(rawBody, MAX_BODY_CHARS),
    truncated: rawBody.length > MAX_BODY_CHARS,
    helperFiles: Array.isArray(skill.helperFiles) ? skill.helperFiles.slice() : [],
  };
}

module.exports = {
  SKILL_FILE,
  MAX_NAME_CHARS,
  MAX_DESCRIPTION_CHARS,
  MAX_BODY_CHARS,
  MAX_CATALOG_SKILLS,
  MAX_CATALOG_CHARS,
  MAX_CATALOG_DESC,
  parseFrontmatter,
  parseSkill,
  loadSkills,
  firstParagraph,
  truncateText,
  buildSkillCatalog,
  buildSkillLoadResult,
  tokenize,
  matchSkills,
  parseSlashSkill,
  SKILL_MATCH_THRESHOLD,
  MAX_TURN_SKILLS,
};
