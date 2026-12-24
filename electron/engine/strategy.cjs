"use strict";

/**
 * Hybrid routing strategy for Ket Code (local Qwen + cloud OmniRoute/API).
 *
 * Strategies:
 *   auto        — plain confident chat -> Local; coding/tool/uncertain turns -> Cloud coder (fallback: Local lean)
 *   cloud-first — Cloud for everything; fallback to Local on failure
 *   local-first — Local for everything; fallback to Cloud when Local returns nothing (legacy engine default)
 */

const STRATEGIES = Object.freeze(["auto", "cloud-first", "local-first"]);

const LOCAL_TOOL_NAMES = Object.freeze([
  "read_file",
  "edit_file",
  "write_file",
  "list_dir",
  "grep",
  "glob",
  "run_command",
  "task_plan",
  "load_skill",
  "web_search",
  "routine",
]);

// Local workers get the same skill catalog as cloud workers: every installed skill's
// name + description is listed so the model can pick one on its own (Claude Code style).
const LOCAL_SKILLS_CATALOG_CHARS = 8000;
const LOCAL_SKILLS_MAX_COUNT = 40;

function normalizeStrategy(value, fallback = "auto") {
  const s = String(value ?? "").trim().toLowerCase();
  if (STRATEGIES.includes(s)) return s;
  return STRATEGIES.includes(fallback) ? fallback : "auto";
}

function resolveLocalToolNames(settings) {
  const list = settings?.agent?.localTools;
  if (Array.isArray(list) && list.length > 0) {
    const cleaned = list.map((x) => String(x || "").trim()).filter(Boolean);
    if (cleaned.length > 0) return cleaned;
  }
  return [...LOCAL_TOOL_NAMES];
}

function filterToolsByAllowlist(tools, allowlist) {
  const arr = Array.isArray(tools) ? tools : [];
  if (!Array.isArray(allowlist) || allowlist.length === 0) return arr;
  const allow = new Set(allowlist.map((n) => String(n || "").trim()));
  return arr.filter((t) => t && allow.has(String(t.name || "")));
}

/**
 * Decide which worker should handle this turn.
 * Returns { worker: "cloud" | "local", role: "coder" | "chat" | "local", reason: string, fallback: "cloud" | "local" | null, isTask: boolean }.
 */
function pickWorker({
  strategy = "auto",
  intent = "chat",
  uncertain = false,
  hasTools = false,
  hasAttachments = false,
  hasHistoryWithTools = false,
  lastAssistantEndedWithToolCall = false,
  force = null,
  cloudReady = false,
  localReady = false,
  cloudHealthy = true,
} = {}) {
  const mode = normalizeStrategy(strategy, "auto");
  const isTask = Boolean(
    hasTools ||
    intent === "task" ||
    uncertain ||
    hasAttachments ||
    hasHistoryWithTools ||
    lastAssistantEndedWithToolCall
  );

  // Explicit user override (/coder, /local) always wins when that side exists.
  if (force === "coder") {
    if (cloudReady) return { worker: "cloud", role: "coder", reason: "forced-coder", fallback: null, isTask };
    return { worker: "local", role: "local", reason: "forced-coder-no-cloud", fallback: null, isTask };
  }
  if (force === "local") {
    if (localReady) return { worker: "local", role: "local", reason: "forced-local", fallback: cloudReady ? "cloud" : null, isTask };
    return { worker: "cloud", role: isTask ? "coder" : "chat", reason: "forced-local-no-local", fallback: null, isTask };
  }

  // Only one side configured.
  if (!cloudReady && localReady) {
    return { worker: "local", role: "local", reason: "only-local", fallback: null, isTask };
  }
  if (cloudReady && !localReady) {
    return { worker: "cloud", role: isTask ? "coder" : "chat", reason: "only-cloud", fallback: null, isTask };
  }

  // Neither flagged ready (defensive fallback).
  if (!cloudReady && !localReady) {
    return { worker: "cloud", role: isTask ? "coder" : "chat", reason: "default-cloud", fallback: null, isTask };
  }

  if (mode === "local-first") {
    return {
      worker: "local",
      role: "local",
      reason: isTask ? "local-first-task" : "local-first-chat",
      fallback: cloudHealthy ? "cloud" : null,
      isTask,
    };
  }

  if (mode === "cloud-first") {
    if (!cloudHealthy) {
      return {
        worker: "local",
        role: "local",
        reason: "cloud-unavailable-circuit-open",
        fallback: null,
        isTask,
      };
    }
    return {
      worker: "cloud",
      role: isTask ? "coder" : "chat",
      reason: isTask ? "cloud-first-task" : "cloud-first-chat",
      fallback: "local",
      isTask,
    };
  }

  // strategy === "auto"
  if (isTask) {
    if (!cloudHealthy) {
      return {
        worker: "local",
        role: "local",
        reason: "cloud-unavailable-circuit-open",
        fallback: null,
        isTask: true,
      };
    }
    const reason = uncertain
      ? "auto-uncertain-to-cloud"
      : hasAttachments
        ? "auto-attachment-to-cloud"
        : hasHistoryWithTools || lastAssistantEndedWithToolCall
          ? "auto-tool-followup-to-cloud"
          : "auto-task-to-cloud";
    return {
      worker: "cloud",
      role: "coder",
      reason,
      fallback: "local",
      isTask: true,
    };
  }

  return {
    worker: "local",
    role: "local",
    reason: "auto-chat-to-local",
    fallback: cloudHealthy ? "cloud" : null,
    isTask: false,
  };
}

module.exports = {
  STRATEGIES,
  LOCAL_TOOL_NAMES,
  LOCAL_SKILLS_CATALOG_CHARS,
  LOCAL_SKILLS_MAX_COUNT,
  normalizeStrategy,
  resolveLocalToolNames,
  filterToolsByAllowlist,
  pickWorker,
};
