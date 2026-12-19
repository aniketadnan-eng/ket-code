"use strict";

// Keep ordinary conversation snappy on local inference while preserving the configured
// ceiling for coding and explicitly long-form work. max_tokens is only a ceiling; models
// can still stop early at EOS.
const CONCISE_CHAT_MAX_TOKENS = 1200;
const EXPANDED_ANSWER_RE = /\b(essay|report|comprehensive|in[- ]depth|in detail|deep dive|thorough|long[- ]form|detailed guide|step[- ]by[- ]step|write at least|over \d+ words|\d+[- ]word)\b/i;

function isExpandedAnswer(userText = "") { return EXPANDED_ANSWER_RE.test(String(userText)); }
function budgetForTurn({ configured, intent = "chat", userText = "" } = {}) {
  const n = Number(configured);
  const cap = Number.isFinite(n) && n > 0 ? Math.floor(n) : 4096;
  if (intent === "chat" && !isExpandedAnswer(userText)) return Math.min(cap, CONCISE_CHAT_MAX_TOKENS);
  return cap;
}
function reasoningEffortForTurn({ intent = "chat", userText = "" } = {}) {
  if (intent === "chat") return isExpandedAnswer(userText) ? "low" : "off";
  // Coding, tool-using and other routed task turns retain the high-effort local profile.
  return "xhigh";
}

module.exports = { CONCISE_CHAT_MAX_TOKENS, budgetForTurn, reasoningEffortForTurn, isExpandedAnswer };
