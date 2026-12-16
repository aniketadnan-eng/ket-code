"use strict";

const ADVISOR_TAG = "[ADVISOR HINT from frontier model, NOT from the user. Verify before applying]";
const MAX_ADVICE_CHARS = 4000;
const MAX_ESCALATIONS = 2;
const CONSECUTIVE_FAILURES = 3;
const IDENTICAL_REPEATS = 3;
const EMPTY_REPLY_LIMIT = 2;

const META_REFUSAL_PATTERNS = [
  /\bno prior (task|context|question|conversation)\b/i,
  /\bthere is no (prior )?(task|context|question|code|message|conversation)\b/i,
  /\bno context (was )?(provided|given|included)?\b/i,
  /\b(message|prompt|request) (came through|came in|appears to be|is) empty\b/i,
  /\bit looks like your message came through empty\b/i,
  /\bi don'?t (see|have) (any |a )?(question|task|code|message|context)\b/i,
  /\bi (do not|don't) (see|have) (any |a )?(question|task|code|message|context)\b/i,
  /\bcannot (complete|verify|proceed|answer)\b/i,
  /\bcan'?t (complete|verify|proceed|answer)\b/i,
  /\bunable to (complete|verify|proceed|answer)\b/i,
  /\bplease (provide|share|paste|give|send) (the |your |a )?(question|code|task|context|files?|more)\b/i,
  /\b(need|require) more (context|information|details)\b/i,
  /\bwhat (would you like|do you want) me to (do|help|fix|work on)\b/i,
];

const FOLLOW_UP_RE =
  /^(so|did|do|does|is|are|was|were|what|why|how|where|when|can|could|would|will|ok|okay|yes|no|thanks|continue|and)\b/i;

function isSubstantiveTask(text) {
  const t = String(text || "").trim();
  if (!t) return false;
  if (t.length < 8) return false;
  if (FOLLOW_UP_RE.test(t) && t.split(/\s+/).length <= 6) return false;
  return true;
}

function summarizeToolResult(entry) {
  const name = String(entry?.name || "tool");
  const res = entry?.result || {};
  const target = entry?.args?.path || entry?.args?.file_path || entry?.args?.command || "";
  if (res.ok === false) {
    const err = String(res.error || res.stderr || "failed").replace(/\s+/g, " ").slice(0, 180);
    return `${name}${target ? ` (${String(target).slice(0, 80)})` : ""}: FAILED - ${err}`;
  }
  const content = typeof res.content === "string" ? res.content.replace(/\s+/g, " ").slice(0, 100) : "";
  return `${name}${target ? ` (${String(target).slice(0, 80)})` : ""}: ok${content ? ` - ${content}` : ""}`;
}

/**
 * Build a self-contained escalation brief from active task state.
 * Pure function: no I/O. Returns { text, question, goal, userTurns, filesInspected, filesTouched, toolSummaries, stallReason }.
 */
function buildEscalationBrief(state = {}) {
  const history = Array.isArray(state.history) ? state.history : [];
  const msgText = (m) => String(m?.text ?? m?.content ?? "").trim();

  const historyUsers = history.filter((m) => m && m.role === "user" && msgText(m)).map(msgText);
  const currentUser = String(state.userText ?? state.currentUser ?? "").trim();
  const explicitTurns = Array.isArray(state.userTurns) ? state.userTurns.map((t) => String(t).trim()).filter(Boolean) : null;
  const allUserTurns = explicitTurns
    ? explicitTurns
    : [...historyUsers, ...(currentUser ? [currentUser] : [])];
  const userTurns = allUserTurns.slice(-3);

  // Active goal: explicit goal, else the last substantive task (not a short follow-up).
  let goal = String(state.goal || "").trim();
  if (!goal) {
    for (let i = allUserTurns.length - 1; i >= 0; i -= 1) {
      if (isSubstantiveTask(allUserTurns[i])) {
        goal = allUserTurns[i];
        break;
      }
    }
    if (!goal) goal = userTurns[userTurns.length - 1] || "(no goal recorded)";
  }

  const toolResults = Array.isArray(state.lastToolResults)
    ? state.lastToolResults
    : Array.isArray(state.toolResults)
      ? state.toolResults
      : [];
  const toolSummaries = toolResults.slice(-5).map(summarizeToolResult);

  const filesInspected = Array.from(
    new Set([
      ...(state.filesInspected || []),
      ...(state.editedFiles || []),
      ...toolResults.map((t) => t?.args?.path ?? t?.args?.file_path).filter(Boolean),
    ].map(String))
  ).slice(0, 20);
  const filesTouched = Array.from(new Set((state.filesTouched || state.editedFiles || []).map(String)));
  const stallReason = String(state.stallReason ?? state.reason ?? "unknown stall").trim();

  const question = `What is the single minimal next action to get past this stall and finish the goal: "${goal.slice(0, 200)}"?`;

  const lines = [
    "You are advising an autonomous coding agent that is stuck. The full task context is below.",
    "Give a short, concrete next step. Do not ask for more context.",
    "",
    "ACTIVE GOAL:",
    goal,
    "",
    `LAST ${userTurns.length} USER TURN${userTurns.length === 1 ? "" : "S"}:`,
    ...userTurns.map((t, i) => `${i + 1}. ${t.slice(0, 500)}`),
    "",
    "FILES INSPECTED:",
    filesInspected.length ? filesInspected.map((f) => `- ${f}`).join("\n") : "(none recorded)",
    "",
    "FILES TOUCHED/EDITED:",
    filesTouched.length ? filesTouched.map((f) => `- ${f}`).join("\n") : "(none)",
    "",
    "RECENT TOOL RESULTS:",
    toolSummaries.length ? toolSummaries.map((s) => `- ${s}`).join("\n") : "(none recorded)",
    "",
    "STALL REASON:",
    stallReason,
    "",
    "SPECIFIC QUESTION:",
    question,
  ];

  return {
    text: lines.join("\n"),
    question,
    goal,
    userTurns,
    filesInspected,
    filesTouched,
    toolSummaries,
    stallReason,
  };
}

/** Validate Frontier advice before injection. Returns { ok, text } or { ok: false, reason }. */
function validateAdvice(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return { ok: false, reason: "empty reply" };
  if (/^(error:|err:)/i.test(raw)) return { ok: false, reason: "error reply" };
  if (raw.length < 12) return { ok: false, reason: "reply too short" };
  for (const re of META_REFUSAL_PATTERNS) {
    if (re.test(raw)) return { ok: false, reason: "meta/no-context reply" };
  }
  const capped =
    raw.length > MAX_ADVICE_CHARS ? `${raw.slice(0, MAX_ADVICE_CHARS)}\n[truncated]` : raw;
  return { ok: true, text: capped };
}

function toolCallSig(entry) {
  let s = "";
  try {
    s = JSON.stringify(entry?.args ?? {});
  } catch {
    s = String(entry?.args);
  }
  return `${entry?.name ?? "tool"}:${s}`;
}

/**
 * Pure stall detection. Only real stall signals count:
 * consecutive failed tool calls, identical repeated calls, repeated empty replies,
 * or a critic-rejected edit. The step limit alone is never a stall or an escalation trigger.
 * A short follow-up is never a stall by itself.
 */
function detectStall(state = {}) {
  const toolResults = Array.isArray(state.toolResults) ? state.toolResults : [];
  const emptyReplyCount = Number(state.emptyReplyCount || 0);

  let tailFailures = 0;
  for (let i = toolResults.length - 1; i >= 0; i -= 1) {
    const r = toolResults[i]?.result;
    if (r && r.ok === false) tailFailures += 1;
    else break;
  }
  if (tailFailures >= CONSECUTIVE_FAILURES) {
    const lastErr = String(toolResults[toolResults.length - 1]?.result?.error || "tool failed").slice(0, 200);
    return {
      stalled: true,
      kind: "consecutive_failures",
      reason: `${tailFailures} consecutive tool calls failed. Last error: ${lastErr}`,
    };
  }

  // A-B-A-B cycle detection (before identical repeats, which would also match).
  const sigs = toolResults.map(toolCallSig);
  for (let period = 2; period <= 4; period += 1) {
    if (sigs.length < period * 3) continue;
    let laps = 1;
    while (true) {
      const base = sigs.length - period * (laps + 1);
      if (base < 0) break;
      let equal = true;
      for (let i = 0; i < period; i += 1) {
        if (sigs[base + i] !== sigs[sigs.length - period + i]) { equal = false; break; }
      }
      if (!equal) break;
      laps += 1;
    }
    if (laps >= 3) {
      return {
        stalled: true,
        kind: "identical_cycle",
        reason: `The same cycle of ${period} tool calls repeated ${laps} times.`,
      };
    }
  }

  const counts = new Map();
  for (const entry of toolResults) {
    const sig = toolCallSig(entry);
    const n = (counts.get(sig) || 0) + 1;
    counts.set(sig, n);
    if (n >= IDENTICAL_REPEATS) {
      return {
        stalled: true,
        kind: "identical_repeats",
        reason: `Tool '${entry?.name ?? "tool"}' was called ${n} times with identical arguments.`,
      };
    }
  }

  if (emptyReplyCount >= EMPTY_REPLY_LIMIT) {
    return { stalled: true, kind: "empty_replies", reason: `${emptyReplyCount} empty model replies in a row.` };
  }

  // A single critic rejection is not enough by itself: require 2 consecutive
  // rejections. (One rejection plus another stall signal is already caught above.)
  if (state.criticRejected) {
    const count = Number(state.criticRejectionCount || 1);
    if (count >= 2) {
      return {
        stalled: true,
        kind: "critic_rejected",
        reason: `Critic rejected the edits ${count} times in a row: ${String(state.criticIssues || "verification failed").slice(0, 200)}`,
      };
    }
  }

  return { stalled: false, kind: null, reason: "" };
}

module.exports = {
  buildEscalationBrief,
  validateAdvice,
  detectStall,
  isSubstantiveTask,
  summarizeToolResult,
  ADVISOR_TAG,
  MAX_ADVICE_CHARS,
  MAX_ESCALATIONS,
  CONSECUTIVE_FAILURES,
  IDENTICAL_REPEATS,
  EMPTY_REPLY_LIMIT,
};
