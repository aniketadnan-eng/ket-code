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
const MAX_BODY_CHARS = 50000;
const MAX_CATALOG_SKILLS = 40;
const MAX_CATALOG_CHARS = 8000;
const MAX_CATALOG_DESC = 200;
const VALID_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEFAULT_BUNDLED_SKILLS_DIR = path.join(__dirname, "..", "bundled-skills");

/** Hermes skills name Hermes tools. Ket maps them to its own tools when it loads a skill. */
const KET_TOOL_MAP = [
  "--- Ket tool map (skills come from Hermes; use Ket tool names instead) ---",
  "- Skill tool / \"call the Skill tool\" -> load_skill({name})",
  "- terminal / shell / execute_code -> run_command",
  "- patch / Edit -> edit_file (exact unique old_string -> new_string)",
  "- read_file / Read -> read_file; write_file / Write -> write_file",
  "- search_files / Grep / Glob -> grep or list_dir",
  "- delegate_task / subagent -> spawn_subagents",
  "- web_search / web_extract -> web_consult",
  "- memory -> memory_write, memory_read, memory_profile",
  "- session_search -> search_chats",
  "- todo -> task_plan",
  "- browser_exec, cronjob, vision_analyze, image_generate, text_to_speech, send_message: not available in Ket. Use the closest Ket tool or tell the user what you cannot do.",
].join("\n");

function withKetToolMap(body) {
  const text = String(body ?? "");
  if (!text) return KET_TOOL_MAP;
  if (text.includes("--- Ket tool map")) return text;
  return text + "\n\n" + KET_TOOL_MAP;
}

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

/** Pull tag words out of the raw frontmatter (top-level `tags` or nested tags such as metadata.hermes.tags). */
function extractTags(raw) {
  const lines = normalizeNewlines(raw).split("\n");
  if (!lines.length || lines[0].trim() !== "---") return [];
  const tags = [];
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") break;
    const m = /^\s*tags\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const rawVal = m[1].trim().replace(/^\[|\]$/g, "");
    for (const part of rawVal.split(",")) {
      const tag = unquote(part).trim();
      if (tag && !tags.includes(tag)) tags.push(tag);
    }
  }
  return tags.slice(0, 20);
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
  // Tolerant name normalization: a loosely-formed plugin may use spaces / mixed case in its
  // skill name. Normalize to the Ket name shape so the skill still loads and is addressable.
  const rawName = String(data.name || folder || "").trim();
  const name = rawName.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9._-]/g, "");
  if (!name || name.length > MAX_NAME_CHARS || !VALID_NAME_RE.test(name)) {
    return { ok: false, error: `invalid skill name: ${rawName || "(empty)"}` };
  }

  // Tolerant description: fall back to the first paragraph of the body, then the folder name,
  // so a single SKILL.md with no frontmatter description still loads.
  const description = String(data.description || firstParagraph(parsed.body) || folder || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DESCRIPTION_CHARS);
  if (!description) return { ok: false, error: "missing description" };

  const disableRaw = String(data["disable-model-invocation"] ?? "").trim().toLowerCase();
  return {
    ok: true,
    skill: {
      name,
      description,
      body: parsed.body,
      tags: extractTags(raw),
      dir,
      file,
      source,
      // Claude-compatible: user-only skill, runs only via /name, hidden from the model.
      disableModelInvocation: disableRaw === "true" || disableRaw === "yes" || disableRaw === "1",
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
  scanCategory(rootDir, source, byName, warn, "", 0);
}

function scanCategory(dir, source, byName, warn, category, depth) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const d of entries) {
    const folder = path.join(dir, d.name);
    // Follow symlinked / junctioned skill folders (for example ~/.claude/skills links).
    let isDir = d.isDirectory();
    if (!isDir && d.isSymbolicLink()) {
      try { isDir = fs.statSync(folder).isDirectory(); } catch { isDir = false; }
    }
    if (!isDir) continue;
    const file = path.join(folder, SKILL_FILE);
    let raw;
    let readFailed = false;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      readFailed = true;
      if (err && err.code !== "ENOENT" && err.code !== "EISDIR") {
        warn(`[skills] skip ${file}: ${err.message || err}`);
      }
    }
    if (readFailed) {
      // Category folder: skills/<category>/<skill>/SKILL.md (one extra level).
      if (depth < 1) scanCategory(folder, source, byName, warn, category || d.name, depth + 1);
      continue;
    }
    const parsed = parseSkill(raw, { folderName: d.name, dir: folder, file, source });
    if (!parsed.ok) {
      warn(`[skills] skip ${file}: ${parsed.error}`);
      continue;
    }
    byName.set(parsed.skill.name, {
      ...parsed.skill,
      category: category || "",
      helperFiles: listHelperFiles(folder),
    });
  }
}

/** Turn the skills settings directory into a real folder path. Empty = ~/.ketcode/skills. */
function resolveSkillsDir(directory, homeDir = os.homedir()) {
  const raw = String(directory ?? "").trim();
  if (!raw) return path.join(homeDir || "", ".ketcode", "skills");
  if (raw === "~") return homeDir || "";
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(homeDir || "", raw.slice(2));
  return path.resolve(raw);
}

/** Copy the bundled skills into the personal skills folder. Never overwrites a skill the user has. */
function ensureBundledSkills({ skillsDir, sourceDir = DEFAULT_BUNDLED_SKILLS_DIR, onWarning } = {}) {
  const warn = typeof onWarning === "function" ? onWarning : () => {};
  const copied = [];
  const skipped = [];
  if (!skillsDir) return { copied, skipped };
  let entries;
  try {
    entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  } catch {
    return { copied, skipped };
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  try {
    fs.mkdirSync(skillsDir, { recursive: true });
  } catch (err) {
    warn(`[skills] cannot create ${skillsDir}: ${err.message || err}`);
    return { copied, skipped };
  }
  for (const d of entries) {
    if (!d.isDirectory()) continue;
    const src = path.join(sourceDir, d.name);
    if (!fs.existsSync(path.join(src, SKILL_FILE))) continue;
    const dest = path.join(skillsDir, d.name);
    if (fs.existsSync(dest)) {
      skipped.push(d.name);
      continue;
    }
    try {
      fs.cpSync(src, dest, { recursive: true });
      copied.push(d.name);
    } catch (err) {
      warn(`[skills] cannot copy ${d.name}: ${err.message || err}`);
    }
  }
  return { copied, skipped };
}

/**
 * Load all skills from personal and workspace folders. Never throws.
 * Workspace skills override personal skills on name clash.
 */
function loadSkills({ workspaceDir, projectDir, homeDir = os.homedir(), skillsDir = "", claudeDir = "", extraSkills = [], onWarning } = {}) {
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
  // Claude Code personal skills (~/.claude/skills) are supported as a read-only source.
  if (homeDir || claudeDir) {
    scanRoot(claudeDir || path.join(homeDir || "", ".claude", "skills"), "claude", byName, warn);
  }
  if (skillsDir || homeDir) {
    scanRoot(skillsDir ? resolveSkillsDir(skillsDir, homeDir) : path.join(homeDir, ".ketcode", "skills"), "personal", byName, warn);
  }
  // Plugin skills (Claude Code plugin layout) come next; personal Ket skills win on a clash.
  for (const sk of Array.isArray(extraSkills) ? extraSkills : []) {
    if (!sk || !sk.name || !sk.description) continue;
    const name = String(sk.name).toLowerCase();
    if (byName.has(name) || !VALID_NAME_RE.test(name) || name.length > MAX_NAME_CHARS) continue;
    byName.set(name, {
      name,
      description: String(sk.description).replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION_CHARS),
      body: String(sk.body ?? ""),
      tags: Array.isArray(sk.tags) ? sk.tags : [],
      dir: sk.dir || "",
      file: sk.path || "",
      source: sk.source || "plugin",
      helperFiles: [],
    });
  }
  // Claude Code project skills (<project>/.claude/skills); workspace .ketcode skills win on a clash.
  if (workspace) scanRoot(path.join(workspace, ".claude", "skills"), "claude-project", byName, warn);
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
    .filter((s) => s && s.name && !s.disableModelInvocation)
    .slice()
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  if (!list.length) return "";
  const header = "--- Available Skills (call load_skill({name}) for full instructions) ---\nBefore you answer or use tools, check this list. If a skill matches the user's request, call load_skill({name}) first and follow its steps. The user does not need to name the skill or type /name.";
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

/** Ordered lowercase words (hyphens, dots and underscores split words). */
function wordList(text) {
  return String(text ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);
}

/** True when the full skill name appears as a contiguous phrase in the user text. */
function hasNamePhrase(userWords, nameWords) {
  if (!nameWords.length || nameWords.length > userWords.length) return false;
  for (let i = 0; i <= userWords.length - nameWords.length; i += 1) {
    let ok = true;
    for (let j = 0; j < nameWords.length; j += 1) {
      if (userWords[i + j] !== nameWords[j]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

/**
 * Score skill name + description against the user message by lowercased token overlap.
 * Returns matches at or above the threshold, sorted by score then name.
 */
/** Save a reusable skill as <root>/<name>/SKILL.md with YAML frontmatter. */
function saveSkill({ name, description, body, tags = [], scope = "global", homeDir = os.homedir(), projectDir = "", skillsDir = "" } = {}) {
  const rawName = String(name ?? "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9._-]/g, "");
  if (!rawName || rawName.length > MAX_NAME_CHARS || !VALID_NAME_RE.test(rawName)) {
    return { ok: false, error: "Invalid skill name. Use kebab-case letters, digits, dot, underscore or dash." };
  }
  const desc = String(description ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION_CHARS);
  if (!desc) return { ok: false, error: "description is required" };
  const textBody = normalizeNewlines(body).trim();
  if (!textBody) return { ok: false, error: "body is required" };
  try {
    const { detectSecret } = require("./memory.cjs");
    if (detectSecret(textBody) || detectSecret(desc)) {
      return { ok: false, code: "forbidden", error: "Never save keys, passwords, tokens or secrets in a skill." };
    }
  } catch { /* safety check is best-effort */ }
  const scopeOut = scope === "project" ? "project" : "global";
  let root;
  if (scopeOut === "project") {
    if (!projectDir) return { ok: false, error: "A project folder is required to save a project skill." };
    root = path.join(String(projectDir), ".ketcode", "skills");
  } else {
    root = skillsDir ? resolveSkillsDir(skillsDir, homeDir) : path.join(homeDir || os.homedir(), ".ketcode", "skills");
  }
  const dir = path.join(root, rawName);
  const file = path.join(dir, SKILL_FILE);
  const existed = fs.existsSync(file);
  const tagList = (Array.isArray(tags) ? tags : typeof tags === "string" ? tags.split(",") : [])
    .map((t) => String(t).replace(/[\r\n,]/g, " ").trim())
    .filter(Boolean)
    .slice(0, 12);
  const front = ["---", `name: ${rawName}`, `description: ${desc}`];
  if (tagList.length) front.push(`tags: ${tagList.join(", ")}`);
  front.push("---", "", textBody, "");
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, front.join("\n"), "utf8");
    fs.renameSync(tmp, file);
  } catch (err) {
    return { ok: false, error: `Could not save skill: ${err?.message ?? err}` };
  }
  return { ok: true, name: rawName, description: desc, tags: tagList, scope: scopeOut, file, created: !existed, updated: existed };
}

// ---- skill usage stats (powers auto-match boosting and growth) ----
function usageFile(homeDir = os.homedir()) {
  return path.join(homeDir || os.homedir(), ".ketcode", "skills", ".usage.json");
}

function skillUsageStats(homeDir = os.homedir()) {
  try {
    const raw = JSON.parse(fs.readFileSync(usageFile(homeDir), "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function recordSkillUse(name, { homeDir = os.homedir(), success = false, use = true } = {}) {
  const key = String(name ?? "").trim().toLowerCase();
  if (!key) return null;
  const stats = skillUsageStats(homeDir);
  const cur = stats[key] && typeof stats[key] === "object" ? stats[key] : { uses: 0, successes: 0 };
  const next = {
    uses: Math.max(0, Number(cur.uses) || 0) + (use ? 1 : 0),
    successes: Math.max(0, Number(cur.successes) || 0) + (success ? 1 : 0),
    lastUsed: Date.now(),
    ...(success ? { lastSuccess: Date.now() } : {}),
  };
  stats[key] = next;
  try {
    const file = usageFile(homeDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(stats, null, 2), "utf8");
    fs.renameSync(tmp, file);
  } catch { /* stats are best-effort */ }
  return next;
}

/** Apply usage stats to ranked matches (success rate + frequency boost, capped). */
function matchSkills(userText, skills, { threshold = SKILL_MATCH_THRESHOLD, stats = null } = {}) {
  const userTokens = tokenize(userText);
  if (!userTokens.size) return [];
  const userWords = wordList(userText);
  const out = [];
  for (const skill of Array.isArray(skills) ? skills : []) {
    if (!skill || !skill.name || skill.disableModelInvocation) continue;
    const skillTokens = tokenize(`${skill.name} ${skill.description || ""} ${(skill.tags || []).join(" ")}`);
    const matched = [];
    for (const tok of skillTokens) {
      if (userTokens.has(tok)) matched.push(tok);
    }
    // A plain mention of the full skill name ("caveman", "use caveman-commit") is a strong
    // match on its own, like Claude Code: no need for a second keyword hit.
    const nameHit = hasNamePhrase(userWords, wordList(skill.name));
    if (matched.length >= threshold || nameHit) {
      const st = stats && typeof stats === "object" ? stats[String(skill.name).toLowerCase()] : null;
      const uses = Number(st?.uses) || 0;
      const successes = Number(st?.successes) || 0;
      const boost = st ? Math.min(0.9, Math.min(0.45, uses * 0.05) + (uses ? Math.min(0.45, (successes / uses) * 0.3) : 0)) : 0;
      out.push({ skill, score: matched.length + boost, matched });
    }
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
    toolMap: KET_TOOL_MAP,
    dir: String(skill.dir || ""),
    helperFiles: Array.isArray(skill.helperFiles) ? skill.helperFiles.slice() : [],
  };
}

module.exports = {
  SKILL_FILE,
  KET_TOOL_MAP,
  withKetToolMap,
  DEFAULT_BUNDLED_SKILLS_DIR,
  resolveSkillsDir,
  ensureBundledSkills,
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
  saveSkill,
  skillUsageStats,
  recordSkillUse,
  SKILL_MATCH_THRESHOLD,
  MAX_TURN_SKILLS,
};
