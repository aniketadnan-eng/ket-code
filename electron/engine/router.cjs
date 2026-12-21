"use strict";

const VAGUE_ONE_WORD_RE = /^(code|fix|help|debug|edit|run|test|build|do it|pls|please)$/i;
const CONFIRM_RE = /^(y|yes|yeah|yep|sure|ok|okay|go|go ahead|do it|proceed|continue|please do|both|the first|the second|that one|no|cancel|stop)\b/i;
const endsWithQuestion = (t) => /\?$/.test(String(t || "").trim().replace(/[\s*_`"')\]]+$/, ""));
const CHAT_GREETING_RE = /^(hi|hello|hey|yo|sup|thanks|thank you|ok|okay|good morning|good night)[!.]*$/i;
// Action verbs and code references: clearly a task for the Coder role.
// Everything else is a normal reply and goes to the Chat role (qwen locally). The Chat
// model still receives tools, so it can act when the user asks in plain words.
// Clear coding task hints: file extensions with real code/doc suffixes, paths, or strong dev terms.
const CLEAR_TASK_HINT_RE = /(\.[a-z][a-z0-9]{0,4}\b|[\\/]|error|exception|stack|bug|refactor|implement|delete|remove|write|edit|test|vitest|build|function|class|const|let|import|fix|debug|install|rename|grep|scan|review|configure|setup|render|restart)/i;

const HAS_CODE_FENCE_RE = /```[\s\S]*```/;
const HAS_FILE_PATH_RE = /(?:^|\s)(?:[A-Za-z]:\\|\.{0,2}\/|[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+|\S+\.(?:js|cjs|mjs|jsx|ts|tsx|py|json|md|css|html|yml|yaml|sh|ps1|toml|go|rs|java|c|cpp|h))\b/i;

/**
 * Tier 0 — Local Qwen Intent Gate.
 * 0 ms fast-path: routes clear coding tasks straight to Tier 1 without calling Local Qwen.
 * Sets `uncertain: true` when regex missed (local classifier ran or fell through to chat),
 * so Auto strategy can route uncertain turns to Cloud instead of weaker Local.
 */
async function classifyIntent({
  userText = "",
  hasHistory = false,
  lastAssistantText = "",
  hasAttachments = false,
  hasHistoryWithTools = false,
  lastAssistantEndedWithToolCall = false,
  callLocal = null,
  model = "qwen-local",
  onEvent = () => {},
}) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const trimmed = String(userText || "").trim();

  // Attachments, code fences, explicit paths, or continuing a tool session are always tasks.
  if (hasAttachments || hasHistoryWithTools || lastAssistantEndedWithToolCall) {
    return { intent: "task", fastPath: true, followUp: Boolean(hasHistory), uncertain: false };
  }
  if (HAS_CODE_FENCE_RE.test(trimmed) || HAS_FILE_PATH_RE.test(trimmed)) {
    return { intent: "task", fastPath: true, uncertain: false };
  }

  // Once a chat has history, the gate must not ask "what do you mean?" with no context.
  // An answer to the assistant's own question, a short confirmation, or a vague word with
  // history is a follow-up task; the full history goes to the model. No tiny classifier.
  if (hasHistory && trimmed) {
    const words = trimmed.split(/\s+/).filter(Boolean).length;
    const answeredAQuestion = endsWithQuestion(lastAssistantText) && words <= 16;
    if (answeredAQuestion || VAGUE_ONE_WORD_RE.test(trimmed) || (CONFIRM_RE.test(trimmed) && words <= 4)) {
      return { intent: "task", fastPath: true, followUp: true, uncertain: false };
    }
    if (CLEAR_TASK_HINT_RE.test(trimmed)) return { intent: "task", fastPath: true, uncertain: false };
    return { intent: "chat", fastPath: true, reply: "", uncertain: false };
  }

  if (!trimmed || VAGUE_ONE_WORD_RE.test(trimmed)) {
    emit({ tier: { id: "local", label: "Local Qwen", model } });
    return {
      intent: "clarify",
      uncertain: true,
      reply: "What specific file, feature, or error would you like me to work on?",
    };
  }

  // A pure greeting on a new chat gets a tiny instant reply (no model call).
  if (!hasHistory && CHAT_GREETING_RE.test(trimmed)) {
    emit({ tier: { id: "local", label: "Local Qwen", model } });
    return {
      intent: "chat",
      uncertain: false,
      reply: "Hey! Ready whenever you are — what are we building or fixing?",
    };
  }

  // Clear coding request -> Coder role, no helper call.
  if (CLEAR_TASK_HINT_RE.test(trimmed)) {
    return { intent: "task", fastPath: true, uncertain: false };
  }

  // Ambiguous short prompt: ask Local Qwen if available.
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  if (typeof callLocal === "function" && wordCount <= 3) {
    try {
      const res = await callLocal({
        prompt:
          "Classify the user message as exactly one word: TASK, CHAT, or CLARIFY.\n" +
          `Message: ${trimmed.slice(0, 200)}`,
      });
      const label = String(res?.text || res || "").trim().toUpperCase();
      if (label.startsWith("TASK")) return { intent: "task", model, uncertain: true };
      if (label.startsWith("CLARIFY")) {
        emit({ tier: { id: "local", label: "Local Qwen", model } });
        return { intent: "clarify", uncertain: true, reply: "What specific file, feature, or error would you like me to work on?" };
      }
      return { intent: "chat", model, reply: "", uncertain: true };
    } catch {
      return { intent: "chat", fastPath: true, reply: "", uncertain: true };
    }
  }

  // Regex missed both greeting and clear task hints: mark uncertain so Auto can prefer Cloud.
  // Clear conversational questions / replies like "Reply with ..." stay chat in non-Auto modes.
  return { intent: "chat", fastPath: true, reply: "", uncertain: true };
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

/**
 * Detect an explicit user override in the message text so "use coder" / "don't touch qwen"
 * or "/coder" / "/local" actually forces the router instead of being ignored.
 * Returns { force: "coder" | "local" | null, noLocalFallback: boolean }.
 */
function parseModelOverride(userText = "") {
  const s = String(userText || "").trim();
  if (!s) return { force: null, noLocalFallback: false };
  const forceCoder =
    /^\/coder\b/i.test(s) ||
    /\b(?:use\s+coder(?:\s+only)?|only\s+use\s+coder|switch\s+to\s+coder|don'?t\s+(?:use|touch)\s+(?:local|qwen)|do\s+not\s+use\s+(?:local|qwen)|no\s+(?:using\s+)?(?:local(?:\s+model|\s+qwen)?|qwen(?:\.?\s*local)?)|not\s+local(?:\s+model|\s+qwen)?)\b/i.test(s);
  if (forceCoder) return { force: "coder", noLocalFallback: true };
  const forceLocal =
    /^\/(?:local|qwen)\b/i.test(s) ||
    /\b(?:use\s+(?:local|qwen)|only\s+use\s+(?:local|qwen)|switch\s+to\s+(?:local|qwen))\b/i.test(s);
  if (forceLocal) return { force: "local", noLocalFallback: false };
  return { force: null, noLocalFallback: false };
}

module.exports = { classifyIntent, routeRole, reviewCloudAnswer, parseModelOverride };
