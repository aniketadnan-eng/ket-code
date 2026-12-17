"use strict";

/**
 * Ket memory (Engine v2), adapted from Hermes:
 * - per-chat running summary (short, updated in the background, loaded on reopen)
 * - shared profile file
 * - searchable chat archive
 * - safety rules for what may be stored
 */

const { maybeSummarize } = require("../summarize.cjs");

const CHAT_SUMMARY_PREFIX =
  "[Summary of the earlier part of this conversation - the newest messages follow in full]\n";

/** System message carrying the running chat summary. Pinned so compaction keeps it. */
function summaryMessage(summary) {
  const s = String(summary ?? "").trim();
  if (!s) return null;
  const text = CHAT_SUMMARY_PREFIX + s;
  return { role: "system", content: text, text, pinned: true, memory: "chat_summary" };
}

/** Prepend the chat summary to a history list (once). */
function withSummary(history, summary) {
  const list = Array.isArray(history) ? history : [];
  const msg = summaryMessage(summary);
  if (!msg) return list;
  if (list.some((m) => m && m.role === "system" && String(m.text ?? m.content ?? "").startsWith("[Summary of the earlier part"))) {
    return list;
  }
  return [msg, ...list];
}

/** Reopen: summary + recent messages, not the whole chat. */
function buildHistoryFromSessionWithSummary(
  sessionMsgs,
  { summary = "", includeToolMessages = true, keepRecent = 24 } = {}
) {
  const { buildHistoryFromSession } = require("./history.cjs");
  const recent = buildHistoryFromSession(sessionMsgs, { includeToolMessages, keepRecent });
  return withSummary(recent, summary);
}

/**
 * Start a background summary update. Returns the promise; callers do not await it
 * so a turn reply is never delayed by summary generation.
 */
function updateChatSummaryInBackground({
  sessionId,
  session = null,
  getSession = null,
  entry,
  store,
  providers = null,
  onResult = null,
} = {}) {
  const p = (async () => {
    const currentSession = session ?? (typeof getSession === "function" ? getSession() : null);
    return maybeSummarize({
      sessionId,
      session: currentSession,
      entry,
      store,
      providers: providers || require("../providers.cjs"),
    });
  })().catch((err) => ({ ok: false, reason: String(err?.message ?? err).slice(0, 200) }));
  if (typeof onResult === "function") {
    p.then(onResult).catch(() => {});
  }
  return p;
}

module.exports = {
  CHAT_SUMMARY_PREFIX,
  summaryMessage,
  withSummary,
  buildHistoryFromSessionWithSummary,
  updateChatSummaryInBackground,
  maybeSummarize,
};
