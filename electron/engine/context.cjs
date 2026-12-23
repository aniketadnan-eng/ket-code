"use strict";

const { isLocalModelEntry: isLocalContextHost } = require("../local-model.cjs");

const COMPACTABLE_TOOLS = new Set(["read_file", "grep", "search_files"]);
const PINNED_TOOLS = new Set(["load_skill"]);
const KEEP_RECENT_TOOLS = 8;
const KEEP_MIN_CHARS = 32000; // legacy fallback when no contextTokens/provider entry is supplied
const LOOP_READ_LIMIT = 2;
const DEFAULT_LOCAL_CONTEXT_TOKENS = 131072;
const DEFAULT_CLOUD_CONTEXT_TOKENS = 32768;
const CHARS_PER_TOKEN = 4;
const BUDGET_RATIO = 0.75; // reserve room for the reply, system prompt and tool schemas
// Local models stay fast only with a lean prompt: cap the working context so old tool
// results are compacted instead of re-read after every prompt-cache miss (Hermes-style).
// 20480 matches the Basalt server default --max-context 32768 --kv-resident 20480,
// leaving ~8K tokens for the reply so a coding turn still fits the 32K window.
const LOCAL_PROMPT_BUDGET_TOKENS = 20480;

/** Per-provider context window in tokens: entry.contextTokens wins, else local 131072 / cloud conservative default. */
function contextTokensFor(entry) {
  const n = Number(entry?.contextTokens ?? entry?.context_tokens);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return isLocalContextHost(entry) ? DEFAULT_LOCAL_CONTEXT_TOKENS : DEFAULT_CLOUD_CONTEXT_TOKENS;
}

/** Working prompt budget: local models use the lean cap; cloud keeps the full window. */
function promptBudgetTokens(entry, probedTokens) {
  const n = Number(probedTokens);
  const base = Number.isFinite(n) && n > 0 ? Math.floor(n) : contextTokensFor(entry);
  return isLocalContextHost(entry) ? Math.min(base, LOCAL_PROMPT_BUDGET_TOKENS) : base;
}

/** Tokens reserved for the reply (maxTokens + a small safety margin); never more than half the window. */
function replyReserveTokens(contextTokens, maxTokens) {
  const n = Number(contextTokens);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const configured = Number(maxTokens);
  const reply = Number.isFinite(configured) && configured > 0 ? configured : Math.floor(n * 0.25);
  const margin = Math.ceil(n * 0.02);
  return Math.min(Math.floor(n * 0.5), Math.ceil(reply + margin));
}

/** Usable prompt tokens: the context window minus room for the reply. */
function compactBudgetTokens(contextTokens, maxTokens) {
  const n = Number(contextTokens);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(1, Math.floor(n - replyReserveTokens(n, maxTokens)));
}

/** Compaction keep-budget in chars. With maxTokens it leaves room for the reply; else 75% of the window. */
function budgetCharsForContext(contextTokens, maxTokens) {
  const n = Number(contextTokens);
  if (!Number.isFinite(n) || n <= 0) return KEEP_MIN_CHARS;
  const usable = maxTokens != null && Number(maxTokens) > 0
    ? compactBudgetTokens(n, maxTokens)
    : Math.floor(n * BUDGET_RATIO);
  return Math.max(1, Math.floor(usable * CHARS_PER_TOKEN));
}

const _toolCharsCache = new WeakMap();

/** Rough token estimate for messages + system prompt + tool schemas (chars / 4). */
function estimateContextTokens(messages, systemPrompt = "", tools = []) {
  let chars = String(systemPrompt ?? "").length;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m) continue;
    chars += String(m.content ?? m.text ?? "").length;
    if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
      try { chars += JSON.stringify(m.toolCalls).length; } catch { chars += 200; }
    }
  }
  if (Array.isArray(tools) && tools.length) {
    let toolChars = _toolCharsCache.get(tools);
    if (toolChars === undefined) {
      try { toolChars = JSON.stringify(tools).length; } catch { toolChars = 2000; }
      _toolCharsCache.set(tools, toolChars);
    }
    chars += toolChars;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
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
  else if (o.contextTokens != null) minKeepChars = budgetCharsForContext(o.contextTokens, o.maxTokens);
  else if (o.entry || o.provider) minKeepChars = budgetCharsForContext(contextTokensFor(o.entry || o.provider), o.maxTokens);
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
  const seenAssistantCallIds = new Set();
  for (const m of list) {
    if (!m || m.role !== "assistant" || !Array.isArray(m.toolCalls)) continue;
    for (const tc of m.toolCalls) {
      const p = tc?.args?.path ?? tc?.args?.file_path;
      if (!p) continue;
      const info = { name: tc.name, path: String(p), key: normalizePathKey(p) };
      if (tc.id) {
        callInfo.set(String(tc.id), info);
        seenAssistantCallIds.add(String(tc.id));
      }
      if (tc.name === "edit_file" || tc.name === "write_file") editedPaths.add(info.key);
    }
  }

  // Cut-point safety: a tool result whose requesting assistant tool_call is not
  // present in the list (e.g. it was dropped by an earlier aggressive pass)
  // must NOT be stubbed — stubbing/keeping an orphaned result can desync the
  // assistant<->tool pairing the API requires. Leave such results intact.
  const hasRequestingCall = (m) => !m || !m.toolCallId || seenAssistantCallIds.has(String(m.toolCallId));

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
    // Cut-point guard: never stub an orphaned tool result (see hasRequestingCall).
    if (!hasRequestingCall(m)) return m;
    const content = String(m.content ?? m.text ?? "");
    if (content.length <= 300) return m;
    const info = m.toolCallId ? callInfo.get(String(m.toolCallId)) : null;
    const stub = compactStub(m.name, info?.path, content.length);
    return { ...m, content: stub, text: stub };
  });
}

/**
 * Compacts messages to fit the context window with room for the reply.
 * Normal pass stubs older tool results. If still over budget (or force=true), it
 * stubs more tool results and then drops the oldest removable message units while
 * keeping system/pinned messages (summary, skills) and the newest user message.
 */
function compactMessagesForBudget(messages, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const ctx = Number(opts.contextTokens) > 0 ? Number(opts.contextTokens) : DEFAULT_LOCAL_CONTEXT_TOKENS;
  const maxTokens = Number(opts.maxTokens) > 0 ? Number(opts.maxTokens) : 0;
  const budgetTokens = compactBudgetTokens(ctx, maxTokens);
  const budgetChars = Math.max(1, budgetTokens * CHARS_PER_TOKEN);
  const force = opts.force === true;
  let out = compactOlderMessages(list, {
    minKeepChars: force ? Math.max(1, Math.floor(budgetChars * 0.35)) : budgetChars,
    maxTokens: maxTokens || undefined,
  });
  const initialTokens = estimateContextTokens(out, opts.systemPrompt, opts.tools);
  // On force (after a real context-window error), shrink to at most 60% of what was sent.
  const targetTokens = force ? Math.max(1, Math.min(budgetTokens, Math.floor(initialTokens * 0.6))) : budgetTokens;
  const over = () => estimateContextTokens(out, opts.systemPrompt, opts.tools) > targetTokens;
  if (!force && !over()) return out;

  // Aggressive pass 1: stub all but the newest non-pinned tool result.
  let keptTools = 0;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const m = out[i];
    if (!m || m.role !== "tool" || m.pinned === true || m.skill || PINNED_TOOLS.has(m.name)) continue;
    if (keptTools < 1) { keptTools += 1; continue; }
    const content = String(m.content ?? m.text ?? "");
    if (content.length <= 300) continue;
    const stub = compactStub(m.name, "(old result)", content.length);
    out[i] = { ...m, content: stub, text: stub };
  }
  if (!over()) return out;

  // Aggressive pass 2: drop the oldest removable units (an assistant tool call plus
  // its tool results is one unit) until the estimate fits. Keep system/pinned
  // messages, the newest user message, and at least the newest droppable unit.
  let lastUserIdx = -1;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i]?.role === "user") { lastUserIdx = i; break; }
  }
  const units = [];
  for (let i = 0; i < out.length;) {
    const m = out[i];
    const idxs = [i];
    if (m && m.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length) {
      let j = i + 1;
      while (j < out.length && out[j]?.role === "tool") { idxs.push(j); j += 1; }
    }
    const fixed = idxs.some((idx) => {
      const x = out[idx];
      return !x || x.role === "system" || x.pinned === true || x.skill || idx === lastUserIdx;
    });
    units.push({ idxs, droppable: !fixed });
    i = idxs[idxs.length - 1] + 1;
  }
  // Dropping history only helps when the fixed part (system prompt + tools) leaves room.
  // With an impossibly tiny window, keep the message/tool pairs and just stub them.
  const fixedTokens = estimateContextTokens([], opts.systemPrompt, opts.tools);
  if (fixedTokens < targetTokens) {
    const droppable = units.filter((u) => u.droppable);
    const protectedUnit = droppable.length ? droppable[droppable.length - 1] : null;
    const dropped = new Set();
    for (const u of units) {
      if (!u.droppable || u === protectedUnit) continue;
      if (!over()) break;
      for (const idx of u.idxs) dropped.add(idx);
    }
    if (dropped.size) out = out.filter((_, idx) => !dropped.has(idx));
    if (!over()) return out;
  }

  // Aggressive pass 3: stub the remaining non-pinned tool results so we fit.
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const m = out[i];
    if (!m || m.role !== "tool" || m.pinned === true || m.skill || PINNED_TOOLS.has(m.name)) continue;
    const content = String(m.content ?? m.text ?? "");
    if (content.length <= 200) continue;
    const stub = compactStub(m.name, "(old result)", content.length);
    out[i] = { ...m, content: stub, text: stub };
  }
  return out;
}

module.exports = {
  compactOlderMessages,
  compactMessagesForBudget,
  estimateContextTokens,
  compactBudgetTokens,
  replyReserveTokens,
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
  LOCAL_PROMPT_BUDGET_TOKENS,
  promptBudgetTokens,
  isLocalContextHost,
  CHARS_PER_TOKEN,
  BUDGET_RATIO,
};
