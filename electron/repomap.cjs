// KetCode V6.0 — PATCH 1: Instant AST/regex repo map generator.
// Gives the local orchestrator a complete map of the codebase in < 2,000 tokens inside the
// static system prompt, so it never wastes turns or cloud calls running blind list_dir /
// search_files. STRICTLY deterministic: files sorted alphabetically, no timestamps, no random
// ordering — the string is byte-stable across runs so the KV prefix cache keeps hitting.
// The in-memory cache is invalidated ONLY by file writes through tools.cjs (invalidateRepoMap).
"use strict";
const fs = require("node:fs");
const path = require("node:path");

// Never scanned (spec: node_modules, .git, test, ket-baseline; plus dot-dirs and .ket state).
const IGNORED_DIRS = new Set(["node_modules", ".git", "test", "ket-baseline", ".ket"]);
const CODE_EXTS = new Set([".cjs", ".js", ".mjs"]);
const DEFAULT_MAX_FILES = 300;      // hard cap so huge trees stay bounded
const DEFAULT_MAX_CHARS = 8000;     // ~2,000 tokens — the map is a hint, not a dump
const MAX_FILE_BYTES = 2 * 1024 * 1024; // skip anything huge
const MAX_KEYS_PER_FILE = 16;       // cap exports/fns listed per file

// In-memory cache: resolved rootDir -> map text. Never invalidated by a clock, so the prompt
// prefix stays byte-stable turn to turn (KV-cache friendly, see Upgrade 1 in agent.cjs).
const cache = new Map();

const relPath = (root, p) => path.relative(root, p).split(path.sep).join("/");

function countLines(text) {
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

function collectFiles(root, maxFiles) {
  const out = [];
  const walk = (dir, depth) => {
    if (out.length >= maxFiles || depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const dirs = [];
    for (const e of entries) {
      if (e.isSymbolicLink()) continue; // no symlink loops
      if (e.isDirectory()) {
        if (!IGNORED_DIRS.has(e.name) && !e.name.startsWith(".")) dirs.push(path.join(dir, e.name));
      } else if (e.isFile() && CODE_EXTS.has(path.extname(e.name).toLowerCase())) {
        try {
          const st = fs.statSync(path.join(dir, e.name));
          if (st.size <= MAX_FILE_BYTES) out.push(path.join(dir, e.name));
        } catch { /* unreadable: skip */ }
      }
    }
    dirs.sort();
    for (const d of dirs) walk(d, depth + 1);
  };
  walk(root, 0);
  // Alphabetical by relative path (ordinal, locale-independent) => deterministic output.
  out.sort((a, b) => (relPath(root, a) < relPath(root, b) ? -1 : 1));
  return out.slice(0, maxFiles);
}

function pushKey(keys, item) {
  const t = item.trim();
  if (!t) return;
  let m = /^([A-Za-z_$][\w$]*)\s*[:=]/.exec(t);
  if (m) { keys.push(m[1]); return; }
  m = /^([A-Za-z_$][\w$]*)$/.exec(t); // shorthand { foo }
  if (m) { keys.push(m[1]); return; }
  m = /^'([^']+)'|^"([^"]+)"/.exec(t); // quoted keys
  if (m) keys.push(m[1] ?? m[2]);
}

/** Keys of the first `module.exports = { ... }` object (brace-depth scanner, string-aware),
 *  plus any `exports.foo = ...` style assignments. Deduplicated, order-preserving. */
function extractModuleExports(text) {
  const keys = [];
  const m = /module\.exports\s*=\s*\{/.exec(text);
  if (m) {
    let i = m.index + m[0].length - 1; // position of the "{"
    let depth = 0, item = "", quote = null;
    for (; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) { item += ch; if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'" || ch === "`") { quote = ch; item += ch; continue; }
      if (ch === "{") { depth += 1; if (depth > 1) item += ch; continue; }
      if (ch === "}") { depth -= 1; if (depth === 0) { pushKey(keys, item); break; } item += ch; continue; }
      if (ch === "," && depth === 1) { pushKey(keys, item); item = ""; continue; }
      if (depth >= 1) item += ch;
    }
  }
  const reStyle = /^\s*exports\.([A-Za-z_$][\w$]*)\s*=/gm;
  let m2;
  while ((m2 = reStyle.exec(text))) keys.push(m2[1]);
  return [...new Set(keys)];
}

/** TOP-LEVEL (column-0) function declarations, classes and arrow-const definitions with line numbers. */
function extractSymbols(text) {
  const fns = [];
  const lines = text.split(/\r\n|\n|\r/);
  lines.forEach((line, idx) => {
    const n = idx + 1;
    let m = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (m) { fns.push({ name: m[1], line: n }); return; }
    m = /^class\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (m) { fns.push({ name: m[1], line: n }); return; }
    m = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(line);
    if (m) fns.push({ name: m[1], line: n });
  });
  return fns;
}

/**
 * Builds the compact repo map for rootDir. Pure — no cache, no clock: two runs on an unchanged
 * tree return byte-identical strings. Format per file (sorted alphabetically):
 *   electron/providers.cjs (418L): exports=[baseUrl, complete] | fns: requestBody:145
 * Output is capped near DEFAULT_MAX_CHARS (~2,000 tokens); overflow gets a deterministic marker.
 */
function buildRepoMap(rootDir, opts = {}) {
  if (!rootDir) return "";
  let root;
  try { root = path.resolve(String(rootDir)); } catch { return ""; }
  try { if (!fs.statSync(root).isDirectory()) return ""; } catch { return ""; }
  const maxFiles = Math.max(1, Number(opts.maxFiles) || DEFAULT_MAX_FILES);
  const maxChars = Math.max(200, Number(opts.maxChars) || DEFAULT_MAX_CHARS);
  const files = collectFiles(root, maxFiles);
  const parts = [];
  let used = 0, omitted = 0;
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    const exports = extractModuleExports(text).slice(0, MAX_KEYS_PER_FILE);
    const fns = extractSymbols(text).slice(0, MAX_KEYS_PER_FILE);
    let entry = `${relPath(root, file)} (${countLines(text)}L)`;
    entry += `: exports=[${exports.join(", ")}]`;
    if (fns.length) entry += ` | fns: ${fns.map((f) => `${f.name}:${f.line}`).join(", ")}`;
    if (used + entry.length + 1 > maxChars) { omitted = files.length - parts.length; break; }
    parts.push(entry);
    used += entry.length + 1;
  }
  if (omitted > 0) parts.push(`(+${omitted} files omitted — use list_dir/read_file for the rest)`);
  return parts.join("\n");
}

/** Cached buildRepoMap: same string for the same unchanged tree, zero rescans per turn. */
function getRepoMap(rootDir, opts) {
  if (!rootDir) return "";
  let key;
  try { key = path.resolve(String(rootDir)); } catch { key = String(rootDir); }
  if (cache.has(key)) return cache.get(key);
  const text = buildRepoMap(rootDir, opts);
  cache.set(key, text);
  return text;
}

/** Invalidate the cache. Called by tools.cjs after a file write — the ONLY invalidation trigger.
 *  With no argument the whole cache is cleared (safe default for writes outside any project). */
function invalidateRepoMap(rootDir) {
  if (rootDir) {
    try { cache.delete(path.resolve(String(rootDir))); } catch { cache.clear(); }
  } else cache.clear();
}

module.exports = { buildRepoMap, getRepoMap, invalidateRepoMap, IGNORED_DIRS, CODE_EXTS };