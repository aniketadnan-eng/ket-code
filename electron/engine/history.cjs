"use strict";

const MAX_HISTORY_TOOL_RESULT_CHARS = 12000;
const MAX_HISTORY_TURN_TOOL_CHARS = 24000;
// Leaner caps for local models: smaller history means faster prompt reads after a cache miss.
const LOCAL_HISTORY_RESULT_CHARS = 4000;
const LOCAL_HISTORY_TURN_CHARS = 8000;
const TRUNCATED_MARKER = "\n…[truncated]";

function truncateToolResultContent(content, maxChars = MAX_HISTORY_TOOL_RESULT_CHARS) {
  let s;
  if (typeof content === "string") {
    s = content;
  } else {
    try {
      s = JSON.stringify(content ?? null);
    } catch {
      s = String(content ?? "");
    }
  }
  if (!Number.isFinite(maxChars) || maxChars <= 0 || s.length <= maxChars) return s;
  if (maxChars <= TRUNCATED_MARKER.length) return TRUNCATED_MARKER.slice(0, Math.max(0, Math.floor(maxChars)));
  return `${s.slice(0, Math.max(0, maxChars - TRUNCATED_MARKER.length))}${TRUNCATED_MARKER}`;
}

function normalizeCall(tc, fallbackId) {
  if (!tc || typeof tc !== "object") return null;
  const fn = tc.function && typeof tc.function === "object" ? tc.function : null;
  const name = String(tc.name ?? fn?.name ?? "").trim();
  if (!name) return null;
  let args = tc.args ?? tc.arguments ?? fn?.arguments ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args || "{}");
    } catch {
      args = { _raw: args };
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) args = {};
  const id = String(tc.id ?? tc.tool_call_id ?? tc.toolCallId ?? fallbackId);
  return { id, name, args };
}

function makeToolMessage(name, toolCallId, content) {
  return {
    role: "tool",
    name,
    toolName: name,
    toolCallId,
    content,
    text: content,
  };
}

/**
 * Normalize a cross-turn tool exchange into protocol-agnostic messages.
 * Every assistant tool_call is emitted with a matching tool result in call order.
 * Missing results get a synthetic error, orphan results are dropped, and large
 * results are truncated so repeated turns cannot blow up the context.
 */
function normalizeToolHistory(messages, { maxResultChars = MAX_HISTORY_TOOL_RESULT_CHARS, maxTurnChars = MAX_HISTORY_TURN_TOOL_CHARS } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  const usedIds = new Set();
  let seq = 1;
  let pending = null;

  const flushPending = () => {
    if (!pending) return;
    const count = pending.calls.length;
    const results = pending.results.map((res, i) => {
      if (res) return res;
      const call = pending.calls[i];
      return makeToolMessage(call.name, call.id, JSON.stringify({ ok: false, error: "tool result missing" }));
    });
    let total = results.reduce((sum, m) => sum + m.content.length, 0);
    if (count > 0 && Number.isFinite(maxTurnChars) && maxTurnChars > 0 && total > maxTurnChars) {
      const perResult = Math.max(200, Math.floor(maxTurnChars / count));
      for (const res of results) {
        if (res.content.length > perResult) {
          const shortened = truncateToolResultContent(res.content, perResult);
          res.content = shortened;
          res.text = shortened;
        }
      }
    }
    out.push(...results);
    pending = null;
  };

  for (const m of list) {
    if (!m || typeof m !== "object") continue;

    if (m.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length) {
      flushPending();
      const calls = [];
      const origKeys = [];
      for (let i = 0; i < m.toolCalls.length; i += 1) {
        const raw = m.toolCalls[i];
        const call = normalizeCall(raw, `hist-${seq}`);
        if (!call) continue;
        let id = call.id;
        if (!id || usedIds.has(id)) id = `hist-${seq}-${i + 1}`;
        while (usedIds.has(id)) id = `${id}-${seq}`;
        usedIds.add(id);
        calls.push({ id, name: call.name, args: call.args });
        origKeys.push(String(raw?.id ?? raw?.tool_call_id ?? raw?.toolCallId ?? call.id ?? id));
        seq += 1;
      }
      if (!calls.length) continue;
      const text = String(m.text ?? m.content ?? "");
      out.push({
        role: "assistant",
        text,
        content: text,
        toolCalls: calls,
      });
      pending = {
        calls,
        origKeys,
        results: new Array(calls.length).fill(null),
      };
      continue;
    }

    if (m.role === "tool") {
      if (!pending) continue; // orphan result: drop it
      const rawId = String(m.toolCallId ?? m.tool_call_id ?? m.toolName ?? m.name ?? "");
      const name = String(m.name ?? m.toolName ?? "").trim();
      let idx = -1;
      if (rawId) {
        idx = pending.origKeys.findIndex((key, i) => !pending.results[i] && key === rawId);
      }
      if (idx < 0 && name) {
        idx = pending.calls.findIndex((call, i) => !pending.results[i] && call.name === name);
      }
      if (idx < 0) continue;
      const content = truncateToolResultContent(m.content ?? m.text ?? "", maxResultChars);
      pending.results[idx] = makeToolMessage(pending.calls[idx].name, pending.calls[idx].id, content);
      continue;
    }

    flushPending();
    if (m.role === "user") {
      const text = String(m.text ?? m.content ?? "");
      out.push({ role: "user", text, content: text });
    } else if (m.role === "assistant") {
      const text = String(m.text ?? m.content ?? "");
      out.push({ role: "assistant", text, content: text });
    }
  }
  flushPending();
  return out;
}

function toolHistoryFromTools(tools) {
  const list = (Array.isArray(tools) ? tools : []).filter(
    (t) => t && typeof t.name === "string" && t.name.trim() && t.state === "done" && t.result !== undefined
  );
  if (!list.length) return [];
  const calls = list.map((t, i) => ({
    id: String(t.id || `ui-${i + 1}`),
    name: String(t.name),
    args: t.args && typeof t.args === "object" ? t.args : {},
  }));
  const results = list.map((t, i) => ({
    role: "tool",
    name: calls[i].name,
    toolCallId: calls[i].id,
    content: JSON.stringify(t.result ?? null),
  }));
  return [{ role: "assistant", text: "", toolCalls: calls }, ...results];
}

function toolHistoryFromProgress(progress) {
  const list = (Array.isArray(progress) ? progress : []).filter(
    (p) => p && (typeof p.name === "string" || typeof p.verb === "string")
  );
  if (!list.length) return [];
  const calls = list.map((p, i) => ({
    id: String(p.id || `prog-${i + 1}`),
    name: String(p.name || p.verb || "tool"),
    args: p.target ? { target: String(p.target) } : {},
  }));
  const results = list.map((p, i) => {
    const receipt = {
      ok: !p.failed,
      reconstructedFromProgress: true,
      ...(p.verb ? { verb: String(p.verb) } : {}),
      ...(p.target ? { target: String(p.target) } : {}),
      ...(p.detail ? { detail: String(p.detail) } : {}),
      ...(p.failed ? { failed: true } : {}),
    };
    return {
      role: "tool",
      name: calls[i].name,
      toolCallId: calls[i].id,
      content: JSON.stringify(receipt),
    };
  });
  return [{ role: "assistant", text: "", toolCalls: calls }, ...results];
}

function buildHistoryFromSession(sessionMsgs, { includeToolMessages = false, keepRecent = 30, maxResultChars, maxTurnChars } = {}) {
  const limit = Number.isFinite(keepRecent) && keepRecent > 0 ? Math.floor(keepRecent) : 30;
  const msgs = (Array.isArray(sessionMsgs) ? sessionMsgs : []).slice(-limit);
  if (!includeToolMessages) {
    return msgs
      .filter((m) => m && m.r !== "tool")
      .filter((m) => m.r !== "b" || String(m.text ?? "").trim().length > 0)
      .map((m) => ({
        role: m.r === "u" ? "user" : "assistant",
        text: m.text ?? "",
        toolReceipt: m.toolReceipt,
        toolReceipts: m.toolReceipts,
      }));
  }

  const history = [];
  for (const m of msgs) {
    if (!m || m.r === "tool") continue;
    if (m.r === "u") {
      const text = String(m.text ?? "");
      history.push({ role: "user", text, content: text });
      continue;
    }
    if (m.r !== "b") continue;
    const raw = Array.isArray(m.toolHistory) && m.toolHistory.length
      ? m.toolHistory
      : (Array.isArray(m.tools) && m.tools.length
          ? toolHistoryFromTools(m.tools)
          : toolHistoryFromProgress(m.progress));
    if (raw.length) {
      const caps = {};
      if (maxResultChars != null) caps.maxResultChars = maxResultChars;
      if (maxTurnChars != null) caps.maxTurnChars = maxTurnChars;
      history.push(...normalizeToolHistory(raw, caps));
    }
    const text = String(m.text ?? "");
    if (text.trim()) history.push({ role: "assistant", text, content: text });
  }
  return history;
}

module.exports = {
  MAX_HISTORY_TOOL_RESULT_CHARS,
  MAX_HISTORY_TURN_TOOL_CHARS,
  LOCAL_HISTORY_RESULT_CHARS,
  LOCAL_HISTORY_TURN_CHARS,
  truncateToolResultContent,
  normalizeToolHistory,
  toolHistoryFromTools,
  toolHistoryFromProgress,
  buildHistoryFromSession,
};
