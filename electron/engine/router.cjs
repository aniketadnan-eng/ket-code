"use strict";

const VAGUE_ONE_WORD_RE = /^(code|fix|help|debug|edit|run|test|build|do it|pls|please)$/i;
const CHAT_GREETING_RE = /^(hi|hello|hey|yo|sup|thanks|thank you|ok|okay|good morning|good night)[!.]*$/i;

/**
 * Tier 0 — Local Qwen Intent Gate.
 * Classifies incoming prompts into `chat`, `clarify`, or `task`.
 * Falls back to fast heuristics if Local Qwen (:8080) is offline.
 */
async function classifyIntent({ userText = "", callLocal = null, model = "qwen-local", onEvent = () => {} }) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  emit({ tier: { id: "local", label: "Local Qwen", model } });

  const trimmed = String(userText || "").trim();
  if (!trimmed || VAGUE_ONE_WORD_RE.test(trimmed)) {
    return {
      intent: "clarify",
      reply: "What specific file, feature, or error would you like me to work on?",
    };
  }

  if (CHAT_GREETING_RE.test(trimmed)) {
    return {
      intent: "chat",
      reply: "Hey! Ready whenever you are — what are we building or fixing?",
    };
  }

  if (typeof callLocal === "function") {
    try {
      const res = await callLocal({
        prompt: `Classify this user message as exactly one word: CHAT, CLARIFY, or TASK.\nMessage: ${trimmed}`,
      });
      const label = String(res?.text || res || "").trim().toUpperCase();
      if (label.startsWith("CLARIFY")) {
        return {
          intent: "clarify",
          reply: "Could you share a bit more detail (file path, expected behavior, or error)?",
        };
      }
      if (label.startsWith("CHAT")) {
        return { intent: "chat", reply: "" };
      }
    } catch {
      // Local Qwen unreachable: fall through to task
    }
  }

  return { intent: "task" };
}

module.exports = { classifyIntent };
