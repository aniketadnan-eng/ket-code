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

/**
 * Route a turn to the right role:
 * - Big tasks -> web_consult (with local fallback)
 * - No-tool messages -> cloud (with local fallback + background local review)
 * - Tool work -> local qwen
 */
function routeRole({
  userText = "",
  hasTools = false,
  isBigTask = false,
  cloudAvailable = true,
  localAvailable = true,
  webConsultAvailable = false,
} = {}) {
  if (isBigTask && webConsultAvailable) {
    return { role: "web_consult", fallback: localAvailable ? "local" : null, backgroundReview: false };
  }
  if (!hasTools && cloudAvailable) {
    return {
      role: "cloud",
      fallback: localAvailable ? "local" : null,
      backgroundReview: Boolean(localAvailable),
    };
  }
  return {
    role: "local",
    fallback: cloudAvailable ? "cloud" : null,
    backgroundReview: false,
  };
}

/**
 * Background local Qwen review of a cloud answer.
 * Only reports a correction when there is a real factual/code error.
 */
async function reviewCloudAnswer({ userText = "", cloudAnswer = "", callLocal = null } = {}) {
  if (typeof callLocal !== "function" || !cloudAnswer) {
    return { hasError: false, correction: "" };
  }
  try {
    const res = await callLocal({
      prompt:
        "Review this cloud answer for real factual or code errors only. " +
        "Ignore style or minor wording. If accurate, reply with exactly: OK\n" +
        "If there is a real error, reply starting with ERROR: followed by the brief correction.\n\n" +
        `Question: ${String(userText).slice(0, 1000)}\n\n` +
        `Answer: ${String(cloudAnswer).slice(0, 3000)}`,
    });
    const text = String(res?.text || res || "").trim();
    if (!text || /^OK\b/i.test(text)) {
      return { hasError: false, correction: "" };
    }
    if (/^ERROR:/i.test(text)) {
      return { hasError: true, correction: text.replace(/^ERROR:\s*/i, "").trim() };
    }
    return { hasError: false, correction: "" };
  } catch {
    return { hasError: false, correction: "" };
  }
}

module.exports = { classifyIntent, routeRole, reviewCloudAnswer };
