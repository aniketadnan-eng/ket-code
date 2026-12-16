"use strict";

const VAGUE_ONE_WORD_RE = /^(code|fix|help|debug|edit|run|test|build|do it|pls|please)$/i;
const CHAT_GREETING_RE = /^(hi|hello|hey|yo|sup|thanks|thank you|ok|okay|good morning|good night)[!.]*$/i;
const CLEAR_TASK_HINT_RE = /(\.[a-z0-9]{1,5}\b|[\\/]|error|exception|stack|bug|refactor|create|implement|add|update|delete|remove|write|edit|test|vitest|build|function|class|const|let|import)/i;

/**
 * Tier 0 — Local Qwen Intent Gate.
 * 0 ms fast-path: routes clear coding tasks straight to Tier 1 without calling Local Qwen.
 * Only invokes Local Qwen when the prompt is genuinely ambiguous (1-3 words without clear intent).
 */
async function classifyIntent({ userText = "", hasHistory = false, callLocal = null, model = "qwen-local", onEvent = () => {} }) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const trimmed = String(userText || "").trim();

  if (hasHistory && trimmed.length > 0) {
    return { intent: "task", fastPath: true };
  }

  if (!trimmed || VAGUE_ONE_WORD_RE.test(trimmed)) {
    emit({ tier: { id: "local", label: "Local Qwen", model } });
    return {
      intent: "clarify",
      reply: "What specific file, feature, or error would you like me to work on?",
    };
  }

  if (CHAT_GREETING_RE.test(trimmed)) {
    emit({ tier: { id: "local", label: "Local Qwen", model } });
    return {
      intent: "chat",
      reply: "Hey! Ready whenever you are — what are we building or fixing?",
    };
  }

  const wordCount = trimmed.split(/\s+/).length;
  if (wordCount >= 4 || CLEAR_TASK_HINT_RE.test(trimmed)) {
    return { intent: "task", fastPath: true };
  }

  emit({ tier: { id: "local", label: "Local Qwen", model } });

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
