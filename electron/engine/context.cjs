"use strict";

const COMPACTABLE_TOOLS = new Set(["read_file", "grep", "search_files"]);
const PINNED_TOOLS = new Set(["load_skill"]);
const KEEP_RECENT_TOOLS = 8;
const KEEP_MIN_CHARS = 32000; // legacy fallback when no contextTokens/provider entry is supplied
const LOOP_READ_LIMIT = 3;
const DEFAULT_LOCAL_CONTEXT_TOKENS = 131072;
const DEFAULT_CLOUD_CONTEXT_TOKENS = 32768;
const CHARS_PER_TOKEN = 4;
const BUDGET_RATIO = 0.75; // reserve room for the reply, system prompt and tool schemas

function isLocalContextHost(entry) {
  if (entry && entry.local === true) return true;
  if (entry && entry.local === false) return false;
  const raw = String(entry?.url || "").trim();
  if (!raw) return false;
  try {
    const u = new URL(raw.includes("://") ? raw : `http://${raw}`);
    let host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0" || host.endsWith(".local")) return true;
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!m) return false;
    const a = Number(m[1]);
    const b = Number(m[2]);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  } catch {
    return false;
  }
}

/** Per-provider context window in tokens: entry.contextTokens wins, else local 131072 / cloud conservative default. */
function contextTokensFor(entry) {
  const n = Number(entry?.contextTokens ?? entry?.context_tokens);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return isLocalContextHost(entry) ? DEFAULT_LOCAL_CONTEXT_TOKENS : DEFAULT_CLOUD_CONTEXT_TOKENS;
}

/** Compaction keep-budget in chars derived from the context window (tokens x chars/token x budget ratio). */
function budgetCharsForContext(contextTokens) {
  const n = Number(contextTokens);
  if (!Number.isFinite(n) || n <= 0) return KEEP_MIN_CHARS;
  return Math.max(1, Math.floor(n * CHARS_PER_TOKEN * BUDGET_RATIO));
}

function normalizePathKey(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function compactStub(name, filePath, size) {
  return `[compacted ${name} result: path=${filePath || "(unknown)"}, size=${size} chars; compacted; re-read only if needed]`;
}

/**
 * Compact older bulky read/search tool results to concise stubs while keeping:
 * - at least the last 8 tool results, and at least ~32k chars (whichever is larger);
 * - the latest read_file of every file read and then edited in this turn (normalized path).
 * Stubs include the path, original size, and a "re-read only if needed" hint.
 */
function compactOlderMessages(messages, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const legacy = typeof opts === "number";
  const o = !legacy && opts && typeof opts === "object" ? opts : {};
  const keepRecentTools = legacy ? opts : o.keepRecentTools ?? KEEP_RECENT_TOOLS;
  let minKeepChars;
  if (legacy) minKeepChars = KEEP_MIN_CHARS;
  else if (o.minKeepChars != null) minKeepChars = Number(o.minKeepChars);
  else if (o.contextTokens != null) minKeepChars = budgetCharsForContext(o.contextTokens);
  else if (o.entry || o.provider) minKeepChars = budgetCharsForContext(contextTokensFor(o.entry || o.provider));
  else minKeepChars = KEEP_MIN_CHARS;

  const keep = new Set();
  let keptTools = 0;
  let keptChars = 0;

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || m.role !== "tool") continue;
    if (keptTools < keepRecentTools || keptChars < minKeepChars) {
      keep.add(i);
      keptTools += 1;
      keptChars += String(m.content ?? m.text ?? "").length;
    } else {
      break;
    }
  }

  // Map toolCallId -> { name, path } so stubs and pins can resolve file paths.
  const callInfo = new Map();
  const editedPaths = new Set();
  for (const m of list) {
    if (!m || m.role !== "assistant" || !Array.isArray(m.toolCalls)) continue;
    for (const tc of m.toolCalls) {
      const p = tc?.args?.path ?? tc?.args?.file_path;
      if (!p) continue;
      const info = { name: tc.name, path: String(p), key: normalizePathKey(p) };
      if (tc.id) callInfo.set(String(tc.id), info);
      if (tc.name === "edit_file" || tc.name === "write_file") editedPaths.add(info.key);
    }
  }

  // Pin the latest read_file of any file read and then edited this turn.
  if (editedPaths.size > 0) {
    const pinned = new Set();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (!m || m.role !== "tool") continue;
      const info = m.toolCallId ? callInfo.get(String(m.toolCallId)) : null;
      if (!info || (info.name !== "read_file" && m.name !== "read_file")) continue;
      if (!editedPaths.has(info.key) || pinned.has(info.key)) continue;
      pinned.add(info.key);
      keep.add(i);
    }
  }

  return list.map((m, idx) => {
    // Pinned messages (injected skill bodies, load_skill results, flagged tool output) are never compacted.
    if (m && (m.pinned === true || m.skill)) return m;
    if (keep.has(idx) || !m || m.role !== "tool" || PINNED_TOOLS.has(m.name) || !COMPACTABLE_TOOLS.has(m.name)) return m;
    const content = String(m.content ?? m.text ?? "");
    if (content.length <= 300) return m;
    const info = m.toolCallId ? callInfo.get(String(m.toolCallId)) : null;
    const stub = compactStub(m.name, info?.path, content.length);
    return { ...m, content: stub, text: stub };
  });
}

module.exports = {
  compactOlderMessages,
  normalizePathKey,
  compactStub,
  PINNED_TOOLS,
  contextTokensFor,
  budgetCharsForContext,
  KEEP_RECENT_TOOLS,
  KEEP_MIN_CHARS,
  LOOP_READ_LIMIT,
  DEFAULT_LOCAL_CONTEXT_TOKENS,
  DEFAULT_CLOUD_CONTEXT_TOKENS,
  CHARS_PER_TOKEN,
  BUDGET_RATIO,
};
