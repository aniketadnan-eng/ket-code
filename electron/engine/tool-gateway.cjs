"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseToolArgs } = require("./parse.cjs");
const { TOOL_SCHEMAS, validateToolArgs } = require("./schema.cjs");
const { evaluatePolicy } = require("./policy.cjs");
const { runShell } = require("./shell.cjs");
const { executeGlob, makeGlobMatcher, lineDelta } = require("./fs-tools.cjs");
const { replace: fuzzyReplace } = require("./edit-replacers.cjs");
const { runPostEditCheck } = require("./post-edit-check.cjs");
const { guardRoutineArgs, executeRoutineTool } = require("./routine-tool.cjs");

const TEXT_EXT = new Set([
  ".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx", ".json", ".jsonc", ".md", ".txt", ".css",
  ".html", ".py", ".yml", ".yaml", ".sh", ".ps1", ".toml", ".xml", ".ini", ".csv", ".sql",
  ".vue", ".svelte", ".go", ".rs", ".rb", ".java", ".c", ".h", ".cpp", ".env", ".gitignore",
]);
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".ketcode", "coverage", "__pycache__", ".venv"]);

function isInside(root, target, isWin) {
  const normRoot = isWin ? root.toLowerCase() : root;
  const normTarget = isWin ? target.toLowerCase() : target;
  return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep);
}

/**
 * Windows-safe path confinement relative to `projectDir`.
 * Normalizes drive-letter casing via `path.resolve()` and never hardcodes a root.
 * Also resolves symlinks so a link inside the workspace cannot escape the root.
 */
function resolveConfinedPath(projectDir, targetPath, fullAccess = false) {
  if (!projectDir) {
    return { ok: false, error: "projectDir is required for path resolution" };
  }
  const root = path.resolve(projectDir);
  const raw = String(targetPath ?? ".");
  if (raw.includes("\0")) return { ok: false, error: "Invalid path" };
  // A Windows absolute path is only absolute on Windows. Elsewhere the backslash→slash
  // rewrite below turns "C:\Windows\win.ini" into a legal-looking RELATIVE path that resolves
  // inside the project, so the escape test would pass and a file literally named "C:/Windows/…"
  // would be opened. Refuse it instead — the model clearly meant a system path.
  if (process.platform !== "win32" && (/^[a-zA-Z]:[\\/]/.test(raw) || /^[\\/]{2}/.test(raw))) {
    return { ok: false, error: `Path '${raw}' is a Windows absolute path and cannot be reached from '${root}'` };
  }
  const rawTarget = raw.replace(/\\/g, "/");
  const resolved = path.resolve(root, rawTarget);

  if (fullAccess === true) {
    return { ok: true, resolved };
  }

  const isWin = process.platform === "win32";
  if (!isInside(root, resolved, isWin)) {
    return {
      ok: false,
      error: `Path '${rawTarget}' escapes projectDir '${root}'`,
    };
  }

  // Symlink / 8.3-name escape check: verify the real path of the nearest existing ancestor.
  try {
    const realRoot = fs.realpathSync.native ? fs.realpathSync.native(root) : fs.realpathSync(root);
    let probe = resolved;
    let guard = 0;
    while (!fs.existsSync(probe) && guard < 64) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
      guard += 1;
    }
    if (fs.existsSync(probe)) {
      const realProbe = fs.realpathSync.native ? fs.realpathSync.native(probe) : fs.realpathSync(probe);
      if (!isInside(realRoot, realProbe, isWin)) {
        return {
          ok: false,
          error: `Path '${rawTarget}' escapes projectDir '${root}' via symlink`,
        };
      }
    }
  } catch {
    // best effort: lexical check already passed
  }

  return { ok: true, resolved };
}

/** Returns a small action-oriented context block around the line where an edit failed. */
function editContext(content, needle) { // (lineHint was dropped: the slice is centred on the needle itself)
  const lines = content.split(/\r?\n/);
  const preview = lines.slice(0, 60).join("\n");
  const target = String(needle || "").split(/\r?\n/)[0].trim();
  let near = -1;
  if (target) {
    const words = target.split(/\s+/).filter((w) => w.length >= 4).slice(0, 3);
    for (let i = 0; i < lines.length; i += 1) {
      if (words.length ? words.some((w) => lines[i].includes(w)) : lines[i].trim() === target) {
        near = i;
        break;
      }
    }
  }
  if (near >= 0) {
    return `Nearest line ${near + 1}: ${JSON.stringify(lines.slice(Math.max(0, near - 1), near + 2).join("\n")).slice(0, 300)}`;
  }
  return `File starts with:\n${preview.slice(0, 300)}`;
}

function applyReplacement(content, oldStr, newStr, replaceAll) {
  const count = content.split(oldStr).length - 1;
  if (count === 0) return null;
  if (count > 1 && !replaceAll) return { ambiguous: count };
  const updated = replaceAll ? content.split(oldStr).join(newStr) : content.replace(oldStr, () => newStr);
  return { updated, replacements: replaceAll ? count : 1 };
}

/**
 * Surgical `old_string` -> `new_string` replacement.
 * - Exact match first.
 * - CRLF/LF normalization fallback.
 * - Trailing-whitespace-insensitive per-line fallback.
 * - Fails loudly with actionable context when not found.
 */
function executeEditFile(resolvedPath, { old_string, new_string, replace_all = false }) {
  if (!fs.existsSync(resolvedPath)) {
    return { ok: false, error: `File not found: ${resolvedPath}` };
  }
  const content = fs.readFileSync(resolvedPath, "utf8");
  const oldStr = String(old_string ?? "");
  const newStr = String(new_string ?? "");
  if (!oldStr.length) return { ok: false, error: "old_string must not be empty" };

  // 1. Exact match
  let res = applyReplacement(content, oldStr, newStr, replace_all);
  if (res && res.ambiguous) {
    return {
      ok: false,
      error: `old_string matched ${res.ambiguous} times (ambiguous). Provide more context or set replace_all: true.`,
    };
  }
  if (res) {
    fs.writeFileSync(resolvedPath, res.updated, "utf8");
    return { ok: true, path: resolvedPath, replacements: res.replacements, mode: "exact" };
  }

  // 2. Line-ending safe match (CRLF <-> LF)
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const oldLf = oldStr.replace(/\r\n/g, "\n");
  const newLf = newStr.replace(/\r\n/g, "\n");
  const contentLf = content.replace(/\r\n/g, "\n");
  res = applyReplacement(contentLf, oldLf, newLf, replace_all);
  if (res && res.ambiguous) {
    return {
      ok: false,
      error: `old_string matched ${res.ambiguous} times after newline normalization (ambiguous). Provide more context or set replace_all: true.`,
    };
  }
  if (res) {
    const out = eol === "\r\n" ? res.updated.replace(/\n/g, "\r\n") : res.updated;
    fs.writeFileSync(resolvedPath, out, "utf8");
    return { ok: true, path: resolvedPath, replacements: res.replacements, mode: "newline-normalized" };
  }

  // 3. Trailing-whitespace-insensitive per-line match
  const fileLines = contentLf.split("\n");
  const oldLines = oldLf.replace(/\n$/, "").split("\n").map((l) => l.replace(/[ \t]+$/, ""));
  const matches = [];
  for (let i = 0; i + oldLines.length <= fileLines.length; i += 1) {
    let hit = true;
    for (let k = 0; k < oldLines.length; k += 1) {
      if (fileLines[i + k].replace(/[ \t]+$/, "") !== oldLines[k]) {
        hit = false;
        break;
      }
    }
    if (hit) matches.push(i);
  }
  if (matches.length === 1 || (matches.length > 1 && replace_all)) {
    const newLines = newLf.replace(/\n$/, "").split("\n");
    // Apply from bottom to top so indices stay valid.
    for (let m = matches.length - 1; m >= 0; m -= 1) {
      fileLines.splice(matches[m], oldLines.length, ...newLines);
    }
    const outLf = fileLines.join("\n");
    const out = eol === "\r\n" ? outLf.replace(/\n/g, "\r\n") : outLf;
    fs.writeFileSync(resolvedPath, out, "utf8");
    return { ok: true, path: resolvedPath, replacements: matches.length, mode: "whitespace-tolerant" };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      error: `old_string matched ${matches.length} times (whitespace-tolerant, ambiguous). Provide more context or set replace_all: true.`,
    };
  }

  // 4. Fuzzy replacer chain ported from OpenCode: line-trimmed, block-anchor, whitespace,
  // indentation, escape-normalized, trimmed-boundary, context-aware. See THIRD-PARTY-NOTICES.md.
  let fuzzyError = null;
  try {
    const fuzzy = fuzzyReplace(contentLf, oldLf, newLf, replace_all);
    const out = eol === "\r\n" ? fuzzy.updated.replace(/\n/g, "\r\n") : fuzzy.updated;
    fs.writeFileSync(resolvedPath, out, "utf8");
    return { ok: true, path: resolvedPath, replacements: fuzzy.replacements, mode: `fuzzy:${fuzzy.strategy}` };
  } catch (e) {
    fuzzyError = e?.message || String(e);
  }
  if (fuzzyError && /multiple matches|Refusing replacement/i.test(fuzzyError)) {
    return { ok: false, error: fuzzyError };
  }

  return {
    ok: false,
    error: `old_string not found in ${path.basename(resolvedPath)}. Re-read the file and copy the exact text. ${editContext(content, oldStr)}`,
  };
}

function executeWriteFile(resolvedPath, { content }) {
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  fs.writeFileSync(resolvedPath, content, "utf8");
  return { ok: true, path: resolvedPath, bytes: Buffer.byteLength(content, "utf8") };
}

const DEFAULT_READ_CHAR_BUDGET = 100000;
// Lean caps for local models: smaller tool results keep prompts fast to read (Hermes-style spill).
const LOCAL_READ_CHAR_BUDGET = 5000;
const LOCAL_PERSIST_RESULT_THRESHOLD = 5000;
const PERSIST_RESULT_THRESHOLD = 100000;
const PERSIST_RESULT_PREVIEW = 1500;

function _truncateToCharBudget(content, maxChars) {
  if (content.length <= maxChars) {
    return { content, linesKept: content === "" ? 0 : content.split("\n").length, truncated: false };
  }
  const lines = content.split("\n");
  const kept = [];
  let running = 0;
  for (const line of lines) {
    const addition = line.length + (kept.length ? 1 : 0);
    if (running + addition > maxChars) break;
    kept.push(line);
    running += addition;
  }
  if (kept.length === 0) kept.push(lines[0].slice(0, maxChars));
  return { content: kept.join("\n"), linesKept: kept.length, truncated: true };
}

function executeReadFile(resolvedPath, args = {}, opts = {}) {
  const charBudget = Number(opts.charBudget) > 0 ? Number(opts.charBudget) : DEFAULT_READ_CHAR_BUDGET;
  if (!fs.existsSync(resolvedPath)) {
    return { ok: false, error: `File not found: ${resolvedPath}` };
  }
  const raw = fs.readFileSync(resolvedPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;
  let start = Number(args.start_line ?? args.offset ?? 1);
  if (!Number.isFinite(start) || start < 1) start = 1;
  let end = args.end_line;
  if (args.limit !== undefined && args.limit !== null) {
    const lim = Math.max(1, Number(args.limit) || 1);
    end = start + lim - 1;
  }
  if (end === undefined || end === null) end = totalLines;
  end = Math.min(totalLines, Math.max(start, Number(end) || totalLines));
  const sliced = lines.slice(start - 1, end).join("\n");
  const budget = _truncateToCharBudget(sliced, charBudget);
  const result = {
    ok: true,
    content: budget.content,
    start_line: start,
    end_line: end,
    total_lines: totalLines,
  };
  if (budget.truncated) {
    const nextOffset = start + budget.linesKept;
    result.truncated = true;
    result.truncated_by = "bytes";
    result.next_offset = nextOffset;
    result.hint = `Output truncated at the ${charBudget.toLocaleString()}-char read budget after ${budget.linesKept} line(s) (showing lines ${start}-${start + budget.linesKept - 1} of ${totalLines}). Use offset=${nextOffset} to continue.`;
    if (budget.linesKept === 1 && sliced.split("\n")[0].length >= charBudget) {
      result.hint += " Note: the first line alone exceeded the budget and was clamped mid-line; its remainder is not retrievable via offset.";
    }
  }
  return result;
}

function executeStudyRepo(resolvedPath, args = {}) {
  if (!fs.existsSync(resolvedPath)) return { ok: false, error: `Directory not found: ${resolvedPath}` };
  const maxFiles = Math.max(1, Math.min(2000, Number(args.max_files ?? args.maxFiles ?? 500)));
  const files = [];
  const counts = {};
  let totalBytes = 0;
  const stack = [resolvedPath];
  let guard = 0;
  while (stack.length && files.length < maxFiles && guard < 100000) {
    guard++;
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const d of entries) {
      if (SKIP_DIRS.has(d.name)) continue;
      const full = path.join(cur, d.name);
      if (d.isDirectory()) { stack.push(full); continue; }
      if (!d.isFile()) continue;
      let size = 0;
      try { size = fs.statSync(full).size; } catch { /* ignore */ }
      const ext = path.extname(d.name).toLowerCase() || "(none)";
      counts[ext] = (counts[ext] || 0) + 1;
      totalBytes += size;
      files.push({ path: path.relative(resolvedPath, full).split(path.sep).join("/"), size });
      if (files.length >= maxFiles) break;
    }
  }
  return { ok: true, root: resolvedPath, fileCount: files.length, totalBytes, byExtension: counts, files: files.slice(0, 200) };
}

function executeListDir(resolvedPath) {
  if (!fs.existsSync(resolvedPath)) {
    return { ok: false, error: `Directory not found: ${resolvedPath}` };
  }
  const entries = fs.readdirSync(resolvedPath, { withFileTypes: true }).map((d) => ({
    name: d.name,
    type: d.isDirectory() ? "dir" : "file",
  }));
  return { ok: true, entries };
}

function walkProject(dir, acc = [], maxFiles = 2000) {
  if (acc.length >= maxFiles) return acc;
  let list;
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const d of list) {
    if (acc.length >= maxFiles) break;
    if (SKIP_DIRS.has(d.name)) continue;
    const full = path.join(dir, d.name);
    if (d.isDirectory()) walkProject(full, acc, maxFiles);
    else if (d.isFile()) acc.push(full);
  }
  return acc;
}

/** Strip glob segments (e.g. `src/*.cjs`) to the nearest real directory. */
function stripGlobPath(target) {
  const parts = String(target || "").split(/[\\/]/);
  const idx = parts.findIndex((p) => /[*?]/.test(p));
  if (idx < 0) return String(target || "");
  if (idx === 0) return ".";
  return parts.slice(0, idx).join(path.sep);
}

function isTextFile(file) {
  const ext = path.extname(file).toLowerCase();
  if (TEXT_EXT.has(ext)) return true;
  if (!ext) return true; // extensionless text files
  return false;
}

function executeGrep(projectDir, rootDir, args = {}) {
  const needle = String(args.pattern ?? args.query ?? args.regex ?? "");
  if (!needle) return { ok: false, error: "pattern is required" };
  let matcher = null;
  try {
    matcher = new RegExp(needle, "i");
  } catch {
    matcher = null; // invalid regex: fall back to literal match
  }
  const literal = needle.toLowerCase();
  const rawRoot = String(rootDir || path.resolve(projectDir)).replace(/\\/g, "/");
  const root = stripGlobPath(rawRoot);
  let stat;
  try {
    stat = fs.statSync(root);
  } catch {
    return { ok: false, error: `Search path not found: ${root}` };
  }
  const isSingleFile = stat.isFile();
  const includeMatch = args.include ? makeGlobMatcher(String(args.include)) : null;
  let files = isSingleFile ? [root] : walkProject(root);
  if (includeMatch && !isSingleFile) {
    files = files.filter((f) => includeMatch(path.relative(root, f).split(path.sep).join("/")));
  }
  const hits = [];
  let filesSearched = 0;
  for (const file of files) {
    if (!isSingleFile && !isTextFile(file)) continue;
    let text;
    try {
      if (fs.statSync(file).size > 1_000_000) continue;
      text = fs.readFileSync(file, "utf8");
      if (text.includes("\0")) continue; // binary guard
      filesSearched += 1;
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && hits.length < 60; i += 1) {
      const line = lines[i];
      const hit = line.toLowerCase().includes(literal) || (matcher ? matcher.test(line) : false);
      if (hit) {
        hits.push({
          file: path.relative(projectDir, file).replace(/\\/g, "/"),
          line: i + 1,
          text: line.trim().slice(0, 160),
        });
      }
    }
    if (hits.length >= 60) break;
  }
  return {
    ok: true,
    hits,
    filesSearched,
    summary: `${hits.length} matches in ${filesSearched} files searched`,
    truncated: hits.length >= 60,
  };
}

function executeRunCommand(command, cwd, opts = {}) {
  return runShell(command, { cwd, timeoutMs: opts.timeoutMs, signal: opts.signal });
}

function _sizeStr(n) {
  const kb = n / 1024;
  return kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb.toFixed(1)} KB`;
}

function persistOversizedText(a, b, c, d) {
  let projectDir, content, toolName, threshold = PERSIST_RESULT_THRESHOLD;
  if (typeof a === "string" && a && fs.existsSync(a)) {
    try {
      if (fs.statSync(a).isDirectory()) {
        projectDir = a;
        content = b;
        toolName = c || "tool";
        if (Number(d) > 0) threshold = Number(d);
      } else {
        projectDir = process.cwd();
        content = a;
        toolName = b || "tool";
        if (Number(c) > 0) threshold = Number(c);
      }
    } catch {
      projectDir = process.cwd();
      content = a;
      toolName = b || "tool";
    }
  } else {
    projectDir = process.cwd();
    content = a;
    toolName = b || "tool";
    if (Number(c) > 0) threshold = Number(c);
  }
  const text = String(content ?? "");
  if (text.length <= threshold) return text;
  const dir = path.join(projectDir, ".ketcode", "cache", "tool_responses");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // ignore
  }
  const filename = `${String(toolName || "tool")}_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`;
  const filePath = path.join(dir, filename);
  try {
    fs.writeFileSync(filePath, text, "utf8");
  } catch {
    const preview = require("../util.cjs").capToolOutput(text, PERSIST_RESULT_PREVIEW).replace(/\b(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{20,})\b/g, "[redacted credential in omitted output]");
    return [
      "<persisted-output>",
      `This tool result was too large (${text.length.toLocaleString()} characters, ${_sizeStr(text.length)}).`,
      "Full output could not be saved to disk.",
      "",
      `Preview (head + tail; full output unavailable):`,
      preview,
      "</persisted-output>",
    ].join("\n");
  }
  const preview = require("../util.cjs").capToolOutput(text, PERSIST_RESULT_PREVIEW).replace(/\b(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{20,})\b/g, "[redacted credential in omitted output]");
  return [
    "<persisted-output>",
    `This tool result was too large (${text.length.toLocaleString()} characters, ${_sizeStr(text.length)}).`,
    `Full output saved to: ${filePath}`,
    "Use the read_file tool with offset and limit to access specific sections of this output.",
    "",
    `Preview (head + tail):`,
    preview,
    "</persisted-output>",
  ].join("\n");
}

/**
 * Create a tool gateway bound to a turn's context.
 */
function createToolGateway({
  projectDir,
  mode = "ask",
  alwaysAllowed = [],
  fullAccess = false,
  onAsk = null,
  onBeforeEdit = null,
  onRepoMapRefresh = null,
  customHandlers = {},
  readCharBudget = null,
  persistThreshold = null,
  // Plugin / Claude-style tool hooks: pre may block the call, post may add context text.
  preToolHook = null,
  postToolHook = null,
  // Task D: syntax check defaults on; tsc --noEmit defaults off (opt-in via agent.postEditCheck).
  postEditSyntaxCheck = true,
  postEditTsc = false,
  dataDir = null,
}) {
  let checkpointId = null;
  let checkpointCalled = false;
  // path -> mtime (ms) of the file when the model last read or wrote it through this gateway.
  const readStamps = new Map();
  const stampFile = (p) => { try { readStamps.set(p, fs.statSync(p).mtimeMs); } catch { /* ignore */ } };
  const effectiveReadBudget = Number(readCharBudget) > 0 ? Number(readCharBudget) : DEFAULT_READ_CHAR_BUDGET;
  const effectivePersistThreshold = Number(persistThreshold) > 0 ? Number(persistThreshold) : PERSIST_RESULT_THRESHOLD;

  async function ensureCheckpoint() {
    if (checkpointCalled) return checkpointId;
    checkpointCalled = true;
    if (typeof onBeforeEdit === "function") {
      try {
        checkpointId = (await onBeforeEdit()) ?? null;
      } catch {
        checkpointId = null;
      }
    }
    return checkpointId;
  }

  async function execute(toolName, rawArgs, execOpts = {}) {
    // Normalize aliases used by weaker models
    if (toolName === "search_files" || toolName === "list_files") {
      const aliasArgs = rawArgs && typeof rawArgs === "object" ? { ...rawArgs } : {};
      if (toolName === "list_files") {
        return execute("list_dir", aliasArgs, execOpts);
      }
      if (aliasArgs.query !== undefined && aliasArgs.pattern === undefined) aliasArgs.pattern = aliasArgs.query;
      if (aliasArgs.path === undefined) {
        const alt = aliasArgs.dir ?? aliasArgs.directory ?? aliasArgs.file_path ?? aliasArgs.filePath;
        if (alt !== undefined) aliasArgs.path = alt;
      }
      toolName = "grep";
      rawArgs = aliasArgs;
    }
    if (toolName === "grep") {
      let a = rawArgs;
      if (typeof a === "string") {
        try {
          a = JSON.parse(a);
        } catch {
          a = {};
        }
      }
      const aliasArgs = a && typeof a === "object" ? { ...a } : {};
      if (aliasArgs.pattern === undefined && aliasArgs.query !== undefined) aliasArgs.pattern = aliasArgs.query;
      if (aliasArgs.path === undefined) {
        const alt = aliasArgs.dir ?? aliasArgs.directory ?? aliasArgs.file_path ?? aliasArgs.filePath;
        if (alt !== undefined) aliasArgs.path = alt;
      }
      rawArgs = aliasArgs;
    }
    if (toolName === "spawn_subagent") toolName = "spawn_subagents";
    // Routine date gate runs before schema, policy, and the store. A missing date asks. It does not save.
    if (toolName === "routine" || toolName === "routine_add" || toolName === "routine_change" || toolName === "routine_list") {
      let raw = rawArgs && typeof rawArgs === "object" ? { ...rawArgs } : {};
      if (typeof rawArgs === "string") {
        try { const j = JSON.parse(rawArgs); if (j && typeof j === "object") raw = { ...j }; } catch { /* keep empty */ }
      }
      if (toolName === "routine_add") raw.action = "add";
      if (toolName === "routine_change") raw.action = "change";
      if (toolName === "routine_list") raw.action = "list";
      toolName = "routine";
      const guarded = guardRoutineArgs(raw);
      if (!guarded.ok) {
        return { ok: false, needsDate: Boolean(guarded.needsDate), ask: guarded.ask || null, error: guarded.ask || guarded.error || "Routine call refused" };
      }
      rawArgs = guarded.args;
    }

    // 1. Parse & coerce
    const parsed = parseToolArgs(rawArgs, TOOL_SCHEMAS[toolName]);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const args = parsed.args;

    // 2. Schema validation
    const valid = validateToolArgs(toolName, args);
    if (!valid.ok) {
      return { ok: false, error: valid.error };
    }

    // 3. Path confinement
    let resolvedPath = null;
    if (["read_file", "write_file", "edit_file", "list_dir", "grep", "glob", "study_repo"].includes(toolName)) {
      const target = args.path ?? ".";
      const confined = resolveConfinedPath(projectDir, target, fullAccess);
      if (!confined.ok) {
        return { ok: false, error: confined.error };
      }
      resolvedPath = confined.resolved;
    } else if (toolName === "run_command" && args.cwd) {
      const confined = resolveConfinedPath(projectDir, args.cwd, fullAccess);
      if (!confined.ok) {
        return { ok: false, error: confined.error };
      }
      resolvedPath = confined.resolved;
    }

    // 3a. Stale-file guard: refuse to overwrite a file that changed on disk after the model read it.
    if ((toolName === "edit_file" || toolName === "write_file") && resolvedPath) {
      const seen = readStamps.get(resolvedPath);
      if (seen !== undefined) {
        let now = null;
        try { now = fs.statSync(resolvedPath).mtimeMs; } catch { now = null; }
        if (now !== null && now > seen + 1) {
          return {
            ok: false,
            stale: true,
            error: `${path.basename(resolvedPath)} changed on disk after you last read it (the user, a formatter or a command edited it). Re-read it with read_file, then redo the change against the current content.`,
          };
        }
      }
    }

    // 3b. PreToolUse hooks (context feeds; exit code 2 blocks the call)
    let preHookText = "";
    if (typeof preToolHook === "function") {
      try {
        const h = await preToolHook({ toolName, args, resolvedPath });
        if (h && h.block) {
          return { ok: false, error: h.error || "Blocked by PreToolUse hook", hookBlocked: true };
        }
        if (h && h.text) preHookText = String(h.text).slice(0, 2000);
      } catch { /* hooks must never break a tool */ }
    }
    const applyHooks = async (res) => {
      let postText = "";
      if (typeof postToolHook === "function") {
        try {
          const h = await postToolHook({ toolName, args, resolvedPath, result: res });
          if (h && h.text) postText = String(h.text).slice(0, 2000);
        } catch { /* hooks are optional */ }
      }
      const extra = [preHookText, postText].filter(Boolean).join("\n").trim();
      if (!extra) return res;
      if (res && typeof res === "object" && !Array.isArray(res)) {
        return { ...res, hookContext: [res.hookContext, extra].filter(Boolean).join("\n").slice(0, 4000) };
      }
      return { ok: res !== false, result: res, hookContext: extra.slice(0, 4000) };
    };

    // 4. Policy check
    const policy = evaluatePolicy({ toolName, args, mode, alwaysAllowed, fullAccess });
    if (policy.decision === "deny") {
      return { ok: false, error: policy.reason || "Denied by policy" };
    }
    if (policy.decision === "ask") {
      if (typeof onAsk === "function") {
        const approved = await onAsk({ toolName, args, destructive: policy.destructive, reason: policy.reason });
        if (!approved) {
          return { ok: false, denied: true, error: policy.reason || "User declined tool execution" };
        }
      } else {
        return { ok: false, needsApproval: true, destructive: policy.destructive, error: policy.reason };
      }
    }

    // 4b. Checkpoint before any mutating action
    if (["edit_file", "write_file", "run_command"].includes(toolName)) {
      await ensureCheckpoint();
    }

    // 5. Execution
    if (typeof customHandlers[toolName] === "function") {
      const res = await customHandlers[toolName](args, { projectDir, resolvedPath });
      if (res == null) return { ok: false, error: `Tool '${toolName}' returned no result` };
      if ((toolName === "edit_file" || toolName === "write_file") && res?.ok && typeof onRepoMapRefresh === "function") {
        await onRepoMapRefresh(resolvedPath);
      }
      return applyHooks(res);
    }

    let result;
    if (toolName === "edit_file") {
      // Hash-anchored batch edits (weak/local models) take precedence when the
      // model submits `edits` with {line:hash} anchors. Otherwise fall back to
      // the classic old/new search-replace path.
      let before = null;
      try { before = fs.readFileSync(resolvedPath, "utf8"); } catch { before = null; }
      if (Array.isArray(args.edits) && args.edits.length > 0) {
        result = require("./hashline.cjs").executeHashEdits(resolvedPath, args);
      } else {
        result = executeEditFile(resolvedPath, args);
      }
      if (result.ok) {
        stampFile(resolvedPath);
        if (before !== null) {
          try { Object.assign(result, lineDelta(before, fs.readFileSync(resolvedPath, "utf8"))); } catch { /* counts are optional */ }
        }
        const check = runPostEditCheck(resolvedPath, { projectDir, enableSyntax: postEditSyntaxCheck, enableTsc: postEditTsc });
        if (check) result.check = check;
      }
      if (result.ok && typeof onRepoMapRefresh === "function") {
        await onRepoMapRefresh(resolvedPath);
      }
    } else if (toolName === "write_file") {
      let beforeW = null;
      try { beforeW = fs.readFileSync(resolvedPath, "utf8"); } catch { beforeW = null; }
      result = executeWriteFile(resolvedPath, args);
      if (result.ok) {
        stampFile(resolvedPath);
        result.created = beforeW === null;
        Object.assign(result, lineDelta(beforeW ?? "", String(args.content ?? "")));
        const check = runPostEditCheck(resolvedPath, { projectDir, enableSyntax: postEditSyntaxCheck, enableTsc: postEditTsc });
        if (check) result.check = check;
      }
      if (result.ok && typeof onRepoMapRefresh === "function") {
        await onRepoMapRefresh(resolvedPath);
      }
    } else if (toolName === "read_file") {
      result = executeReadFile(resolvedPath, args, { charBudget: effectiveReadBudget });
      if (result.ok) stampFile(resolvedPath);
    } else if (toolName === "study_repo") {
      result = executeStudyRepo(resolvedPath, args);
    } else if (toolName === "list_dir") {
      result = executeListDir(resolvedPath);
    } else if (toolName === "grep") {
      result = executeGrep(projectDir, resolvedPath || path.resolve(projectDir), args);
    } else if (toolName === "glob") {
      result = executeGlob(projectDir, resolvedPath || path.resolve(projectDir), args, walkProject);
    } else if (toolName === "task_plan") {
      const tasks = Array.isArray(args.tasks) ? args.tasks : (Array.isArray(args.items) ? args.items : []);
      result = {
        ok: true,
        action: args.action,
        tasks,
        items: tasks,
        ...(args.id !== undefined ? { id: args.id } : {}),
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.note !== undefined ? { note: args.note } : {}),
      };
    } else if (toolName === "run_command") {
      result = await executeRunCommand(args.command, resolvedPath || path.resolve(projectDir), { timeoutMs: args.timeout_ms, signal: execOpts?.signal });
    } else if (toolName === "news_fetch") {
      result = await require("../news-fetch.cjs").fetchNews(args.query, {
        windowDays: args.window_days,
        limit: args.limit,
      });
    } else if (toolName === "web_search") {
      result = await require("../ddg-search.cjs").searchDuckDuckGo(args.query, {
        limit: args.limit,
      });
    } else if (toolName === "routine") {
      result = await executeRoutineTool(args, { dataDir: execOpts?.dataDir || dataDir || null });
    } else {
      const available = [
        "read_file", "edit_file", "write_file", "list_dir", "study_repo", "grep", "glob", "run_command",
        "task_plan", "routine", "memory_profile", "memory_write", "memory_read", "search_chats", "load_skill",
        "web_consult", "news_fetch", "web_search", "plan_task", "computer_use", "spawn_subagents", "pc_maintenance", "clean_laptop", "summarize_context",
        ...Object.keys(customHandlers || {}),
      ];
      result = { ok: false, error: `Unknown tool: ${toolName}. Use one of: ${[...new Set(available)].join(", ")}` };
    }

    // Persist oversized tool results to disk with a preview instead of sending
    // the full payload to the model (Hermes layer-2 tool result storage).
    if (result && typeof result === "object") {
      let persisted = false;
      for (const field of ["content", "stdout", "stderr", "text", "output"]) {
        if (typeof result[field] === "string" && result[field].length > effectivePersistThreshold) {
          result[field] = persistOversizedText(projectDir, result[field], toolName, effectivePersistThreshold);
          persisted = true;
        }
      }
      if (persisted) result.persisted = true;
    } else if (typeof result === "string" && result.length > effectivePersistThreshold) {
      result = persistOversizedText(projectDir, result, toolName, effectivePersistThreshold);
    }

    if (result && typeof result === "object" && checkpointId && result.ok) {
      result.checkpointId = checkpointId;
    }
    return applyHooks(result);
  }

  return { execute, getCheckpointId: () => checkpointId };
}

module.exports = {
  createToolGateway,
  resolveConfinedPath,
  executeEditFile,
  executeReadFile,
  executeStudyRepo,
  persistOversizedText,
  saveOversizedToolResult: persistOversizedText,
  persistToolResult: persistOversizedText,
  maybePersistToolResult: persistOversizedText,
  saveLargeToolResult: persistOversizedText,
  spillToolResult: persistOversizedText,
  PERSIST_RESULT_THRESHOLD,
  DEFAULT_READ_CHAR_BUDGET,
  LOCAL_READ_CHAR_BUDGET,
  LOCAL_PERSIST_RESULT_THRESHOLD,
};
