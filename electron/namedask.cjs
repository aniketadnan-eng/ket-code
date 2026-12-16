// PATCH 24 - "chat gpt" / "chat-gpt" / "chat_gpt" are the same as "chatgpt".
// No dependencies, so requiring this from tools.cjs and agent.cjs cannot be circular.
"use strict";

/** Whole-word "chat" + a run of separators + whole-word "gpt" (any case, any mix of spaces/hyphens/underscores). */
const CHAT_GPT_RE = /(?<=^|[^A-Za-z0-9_])chat[ \t_-]+gpt(?=$|[^A-Za-z0-9_])/gi;

/**
 * Normalize service name spellings in free text: "chat gpt", "chat-gpt",
 * "chat_gpt" (any case, any run of separators) become "chatgpt".
 * No other aliases. Non-strings return "".
 */
function normalizeServiceNames(text) {
  if (typeof text !== "string") return "";
  return text.replace(CHAT_GPT_RE, "chatgpt");
}

/**
 * PATCH 26: Decide if the web:help block should run.
 * If a named service was specified ("ask chatgpt" etc), skip web:help entirely
 * because the named web consult path will run later with the proper service.
 * Returns true if web:help should run (no named service, or a non-string/empty service).
 * Returns false if web:help should NOT run (a named service was specified).
 */
function shouldRunWebHelp(namedService) {
  return !(typeof namedService === "string" && namedService.length > 0);
}

module.exports = { normalizeServiceNames, shouldRunWebHelp };
