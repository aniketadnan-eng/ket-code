"use strict";

const COMPACTABLE_TOOLS = new Set(["read_file", "grep", "search_files"]);
const KEEP_RECENT_TOOLS = 8;
const KEEP_MIN_CHARS = 32000;
const LOOP_READ_LIMIT = 3;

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
  const keepRecentTools =
    typeof opts === "number" ? opts : opts.keepRecentTools ?? KEEP_RECENT_TOOLS;
  const minKeepChars =
    typeof opts === "number" ? KEEP_MIN_CHARS : opts.minKeepChars ?? KEEP_MIN_CHARS;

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
    if (keep.has(idx) || !m || m.role !== "tool" || !COMPACTABLE_TOOLS.has(m.name)) return m;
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
  KEEP_RECENT_TOOLS,
  KEEP_MIN_CHARS,
  LOOP_READ_LIMIT,
};
