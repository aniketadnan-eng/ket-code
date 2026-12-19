"use strict";

// Keep ordinary conversation snappy on local inference while preserving the configured
// ceiling for coding and explicitly long-form work. max_tokens is only a ceiling; models
// can still stop early at EOS.
const CONCISE_CHAT_MAX_TOKENS = 1200;
const EXPANDED_ANSWER_RE = /\b(essay|report|comprehensive|in[- ]depth|in detail|deep dive|thorough|long[- ]form|detailed guide|step[- ]by[- ]step|write at least|over \d+ words|\d+[- ]word)\b/i;
const DEEP_REASONING_RE = /\b(deep(?:ly)?|thorough(?:ly)?|step[- ]by[- ]step|reason carefully|think hard|xhigh)\b/i;

function isExpandedAnswer(userText = "") { return EXPANDED_ANSWER_RE.test(String(userText)); }
function budgetForTurn({ configured, intent = "chat", userText = "" } = {}) {
  const n = Number(configured);
  const cap = Number.isFinite(n) && n > 0 ? Math.floor(n) : 4096;
  if (intent === "chat" && !isExpandedAnswer(userText)) return Math.min(cap, CONCISE_CHAT_MAX_TOKENS);
  return cap;
}
function reasoningEffortForTurn({ intent = "chat", userText = "" } = {}) {
  const text = String(userText);
  if (DEEP_REASONING_RE.test(text)) return "xhigh";
  if (intent === "chat" && !isExpandedAnswer(text)) return "off";
  // Normal coding/task turns and expanded explanatory chat get useful reasoning
  // without imposing xhigh latency unless the user explicitly asks for depth.
  return "low";
}

module.exports = { CONCISE_CHAT_MAX_TOKENS, budgetForTurn, reasoningEffortForTurn, isExpandedAnswer };
