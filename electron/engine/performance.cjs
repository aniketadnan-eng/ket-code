"use strict";

// Keep ordinary conversation snappy on local inference while preserving the configured
// ceiling for coding and explicitly long-form work. max_tokens is only a ceiling; models
// can still stop early at EOS.
const CONCISE_CHAT_MAX_TOKENS = 1200;
const EXPANDED_ANSWER_RE = /\b(essay|report|comprehensive|in[- ]depth|in detail|deep dive|thorough|long[- ]form|detailed guide|step[- ]by[- ]step|write at least|over \d+ words|\d+[- ]word)\b/i;
const DEEP_REASONING_RE = /\b(deep(?:ly)?|thorough(?:ly)?|step[- ]by[- ]step|reason carefully|think hard|high effort|xhigh)\b/i;
const PLANNING_DEBUG_RE = /\b(multi[- ]file|multiple files|across files|plan (?:the |a |this )?(?:change|refactor|implementation|migration)|architecture|debug(?:ging)?|root cause|investigate|trace (?:the|this) (?:bug|issue|error))\b/i;

function isExpandedAnswer(userText = "") { return EXPANDED_ANSWER_RE.test(String(userText)); }
function budgetForTurn({ configured, intent = "chat", userText = "" } = {}) {
  const n = Number(configured);
  const cap = Number.isFinite(n) && n > 0 ? Math.floor(n) : 2048;
  if (intent === "chat" && !isExpandedAnswer(userText)) return Math.min(cap, CONCISE_CHAT_MAX_TOKENS);
  return cap;
}
function reasoningEffortForTurn({ intent = "chat", userText = "" } = {}) {
  const text = String(userText);
  // Reserve thinking for explicit depth: high for deep reasoning, medium for
  // explicit multi-file planning/debugging; everything else stays light.
  if (DEEP_REASONING_RE.test(text)) return "high";
  if (PLANNING_DEBUG_RE.test(text)) return "medium";
  if (intent === "chat") return "low";
  // Tool/task steps default to no thinking on local models.
  return "none";
}

module.exports = { CONCISE_CHAT_MAX_TOKENS, budgetForTurn, reasoningEffortForTurn, isExpandedAnswer };
