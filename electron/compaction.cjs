// KetCode Endurance — 3-stage Head/Torso/Tail compaction with anti-loop guards.
// Pure CommonJS, no native dependencies.
// Stage 1: Cheap zero-LLM pre-pass (pruneOldToolOutputs) - truncates bulky tool outputs older than last 6 messages
// Stage 2: Head/Torso/Tail split (compactMessages) - protects Head+Tail, summarizes Torso
// Dual triggers: proactive (before LLM call when >75% context used) + reactive (on 413/context_length_exceeded)
// Anti-loop: max 2 compactions per turn, must drop tokens by >=20%

"use strict";

const { truncate } = require("./util.cjs");

/**
 * Estimate token count for a message (rough: 1 token ≈ 4 chars for English)
 * @param {string} text 
 * @returns {number}
 */
function estimateTokens(text) {
  return Math.ceil(String(text ?? "").length / 4);
}

/**
 * Stage 1: Prune old tool outputs - truncate bulky tool result messages older than the last N messages.
 * Keeps first 300 + last 300 chars with a [pruned N chars] marker.
 * @param {Array} messages - Full message history (including system, user, assistant, tool)
 * @param {Object} opts - Options
 * @param {number} opts.keepRecent - Number of recent messages to keep unpruned (default: 6)
 * @param {number} opts.headChars - Characters to keep at start of pruned content (default: 300)
 * @param {number} opts.tailChars - Characters to keep at end of pruned content (default: 300)
 * @returns {Array} - New message array with pruned tool outputs
 */
function pruneOldToolOutputs(messages, { keepRecent = 6, headChars = 300, tailChars = 300 } = {}) {
  if (!Array.isArray(messages) || messages.length <= keepRecent) {
    return messages;
  }

  const cutoff = messages.length - keepRecent;
  const out = [];
  let prunedCount = 0;
  let prunedChars = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    // Only prune tool messages older than the cutoff
    if (i < cutoff && msg && msg.role === "tool" && typeof msg.text === "string") {
      const originalLen = msg.text.length;
      if (originalLen > headChars + tailChars) {
        const head = msg.text.slice(0, headChars);
        const tail = msg.text.slice(-tailChars);
        out.push({
          ...msg,
          text: `${head}\n\n[pruned ${originalLen - headChars - tailChars} chars]\n\n${tail}`,
        });
        prunedCount += 1;
        prunedChars += originalLen - headChars - tailChars;
      } else {
        out.push(msg);
      }
    } else {
      out.push(msg);
    }
  }

  // Add a system note if anything was pruned
  if (prunedCount > 0) {
    out.push({
      role: "system",
      text: `[Context compacted: ${prunedCount} old tool output(s) truncated (${prunedChars} chars saved). Recent ${keepRecent} turns preserved.]`,
    });
  }

  return out;
}

/**
 * Stage 1 (OpenCode session/compaction.ts style): keep the most recent tool outputs intact
 * (up to protectRecentChars) and replace older bulky tool outputs with a compact tombstone.
 * The assistant's tool call and its success/failure stay in history, so pruning never causes
 * amnesia about what ran.
 * @param {Array} messages
 * @param {Object} opts
 * @param {number} opts.protectRecentChars - tool-output chars kept verbatim from the end (default 24000)
 * @param {number} opts.minChars - tool outputs at or below this length are kept (default 600)
 * @returns {{ messages: Array, prunedCount: number, prunedChars: number }}
 */
function pruneToolOutputs(messages, { protectRecentChars = 24000, minChars = 600 } = {}) {
  if (!Array.isArray(messages)) return { messages, prunedCount: 0, prunedChars: 0 };
  const out = messages.slice();
  let protectedChars = 0;
  let prunedCount = 0;
  let prunedChars = 0;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const msg = out[i];
    if (!msg || msg.role !== "tool" || typeof msg.text !== "string") continue;
    const len = msg.text.length;
    if (protectedChars < protectRecentChars) { protectedChars += len; continue; }
    if (len <= minChars) continue;
    const name = msg.toolName || "tool";
    out[i] = {
      ...msg,
      text: `[Old tool output pruned to save context — tool: ${name} (${len} chars). Re-run if exact contents are needed again.]`,
    };
    prunedCount += 1;
    prunedChars += len;
  }
  return { messages: out, prunedCount, prunedChars };
}

/**
 * Split messages into Head, Torso, Tail based on token budgets.
 * Head: system prompt + initial user task (first user message after system)
 * Tail: Most recent turns up to token budget, keeping tool_call + tool_result pairs intact
 * Torso: Everything in between
 * @param {Array} messages - Full message history
 * @param {Object} opts - Options
 * @param {number} opts.tailTokenBudget - Token budget for Tail (default: 16000)
 * @param {number} opts.maxTotalTokens - Model context limit (default: 65536)
 * @returns {Object} - { head, torso, tail, headTokens, torsoTokens, tailTokens }
 */
function splitHeadTorsoTail(messages, { tailTokenBudget = 0, maxTotalTokens = 65536 } = {}) {
  const tailBudget = tailTokenBudget > 0 ? tailTokenBudget : Math.floor(maxTotalTokens * 0.25);
  if (!Array.isArray(messages) || messages.length === 0) {
    return { head: [], torso: [], tail: [], headTokens: 0, torsoTokens: 0, tailTokens: 0 };
  }

  // Find head: system prompt + first user message (initial task)
  let headEnd = 0;
  const systemIdx = messages.findIndex(m => m && m.role === "system");
  if (systemIdx >= 0) {
    headEnd = systemIdx + 1;
    // Include the first user message after system as part of head
    for (let i = systemIdx + 1; i < messages.length; i++) {
      if (messages[i] && messages[i].role === "user") {
        headEnd = i + 1;
        break;
      }
    }
  }

  // Build tail from the end, keeping tool_call + tool_result pairs together
  const tail = [];
  let tailTokens = 0;
  
  for (let i = messages.length - 1; i >= headEnd; i--) {
    const msg = messages[i];
    if (!msg) continue;
    
    const msgTokens = estimateTokens(JSON.stringify(msg));
    
    // Check if adding this message would exceed budget
    if (tailTokens + msgTokens > tailBudget && tail.length > 0) {
      // Check if the last message in tail is a tool_result and we're about to add its tool_call
      // or vice versa - we must keep pairs together
      const lastInTail = tail[0]; // tail is built in reverse
      const isToolCall = msg && (msg.toolCalls || (msg.role === "assistant" && msg.toolCalls));
      const isToolResult = lastInTail && lastInTail.role === "tool";
      
      // If we're breaking a tool pair, include this message anyway
      if (isToolCall && isToolResult) {
        tail.unshift(msg);
        tailTokens += msgTokens;
        continue;
      }
      break;
    }
    
    tail.unshift(msg);
    tailTokens += msgTokens;
  }

  const tailStartIdx = messages.length - tail.length;
  const head = messages.slice(0, headEnd);
  const torso = messages.slice(headEnd, tailStartIdx);
  
  const headTokens = head.reduce((sum, m) => sum + estimateTokens(JSON.stringify(m)), 0);
  const torsoTokens = torso.reduce((sum, m) => sum + estimateTokens(JSON.stringify(m)), 0);

  return { head, torso, tail, headTokens, torsoTokens, tailTokens };
}

/**
 * Summarize the Torso into a structured Markdown checkpoint.
 * @param {Array} torsoMessages - Messages to summarize
 * @param {Object} taskPlan - Current task plan (optional)
 * @returns {string} - Structured summary
 */
function summarizeTorso(torsoMessages, taskPlan = null) {
  if (!torsoMessages.length) return "";

  const parts = [
    "## Compacted Conversation Summary",
    "",
    "### Goal & Constraints",
    extractGoal(torsoMessages),
    "",
    "### Verified Files Read",
    extractFilesRead(torsoMessages),
    "",
    "### Completed Work",
    extractCompletedWork(torsoMessages),
    "",
    "### Files Modified",
    extractFilesModified(torsoMessages),
    "",
    "### Active Bugs / Blockers",
    extractBugsBlockers(torsoMessages),
    "",
    "### Exact Next Step",
    extractNextStep(torsoMessages),
  ];

  // Inject live task plan if available
  if (taskPlan && taskPlan.items && taskPlan.items.length) {
    parts.push("");
    parts.push("### Live Task Plan (Pending/In-Progress)");
    for (const item of taskPlan.items) {
      if (item.status === "pending" || item.status === "in_progress") {
        parts.push(`- [${item.status === "in_progress" ? "~" : " "}] #${item.id} ${item.title}${item.note ? ` (${item.note})` : ""}`);
      }
    }
  }

  return parts.join("\n");
}

function extractGoal(messages) {
  // Look for the first user message that seems like a task
  for (const msg of messages) {
    if (msg && msg.role === "user" && msg.text && msg.text.length > 20) {
      // Heuristic: if it contains action words, it's likely the goal
      if (/\b(make|build|create|write|run|execute|fix|debug|refactor|test|deploy|edit|update)\b/i.test(msg.text)) {
        return truncate(msg.text, 500);
      }
    }
  }
  return "Original goal not captured in compacted history.";
}

function extractCompletedWork(messages) {
  const work = [];
  for (const msg of messages) {
    if (msg && msg.role === "assistant" && msg.text) {
      // Look for completion indicators
      const text = msg.text;
      if (/\b(completed|finished|done|fixed|implemented|created|updated|resolved)\b/i.test(text)) {
        const lines = text.split("\n").filter(l => l.trim().length > 10);
        for (const line of lines.slice(0, 3)) {
          work.push(truncate(line.trim(), 200));
        }
      }
    }
  }
  return work.length ? work.join("\n") : "No explicit completion statements found in compacted history.";
}

function extractFilesModified(messages) {
  const files = new Set();
  for (const msg of messages) {
    // Tool messages carry toolName, not name, so file paths come from the
    // assistant toolCalls below (that branch is the only one that can match).
    if (msg && msg.toolCalls) {
      for (const call of msg.toolCalls) {
        if ((call.name === "write_file" || call.name === "edit_file") && call.args?.path) {
          files.add(call.args.path);
        }
      }
    }
  }
  return files.size ? Array.from(files).map(f => `- ${f}`).join("\n") : "No file modifications recorded in compacted history.";
}

function extractFilesRead(messages) {
  const seen = new Set();
  for (const msg of messages) {
    if (!msg || msg.role !== "tool") continue;
    if (msg.toolName && msg.toolName !== "read_file") continue;
    const text = String(msg.text ?? "");
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.path === "string") {
        if (seen.size < 30) seen.add(parsed.path);
        continue;
      }
    } catch { /* fall through to the regex below */ }
    for (const m of text.matchAll(/"path"\s*:\s*"([^"]+)"/g)) {
      let p = m[1];
      try { p = JSON.parse(`"${p}"`); } catch { /* keep raw */ }
      if (seen.size < 30) seen.add(p);
    }
  }
  return seen.size ? [...seen].map((p) => `- ${p}`).join("\n") : "(none recorded)";
}

function extractBugsBlockers(messages) {
  const issues = [];
  for (const msg of messages) {
    if (msg && msg.text) {
      const text = msg.text;
      if (/\b(error|failed|bug|issue|blocker|broken|crash|exception)\b/i.test(text)) {
        const lines = text.split("\n").filter(l => /\b(error|failed|bug|issue|blocker|broken|crash|exception)\b/i.test(l));
        for (const line of lines.slice(0, 2)) {
          issues.push(truncate(line.trim(), 200));
        }
      }
    }
  }
  return issues.length ? issues.join("\n") : "No active bugs or blockers recorded in compacted history.";
}

function extractNextStep(messages) {
  // Look at the last assistant message for intent
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && msg.role === "assistant" && msg.text) {
      const text = msg.text;
      // Look for forward-looking statements
      const match = text.match(/(?:next|will|now|then)\s+(?:i\s+)?(?:will\s+)?(?:need\s+to\s+)?(?:run|check|test|verify|fix|edit|read|write|run)\b[^.!?]*/i);
      if (match) return truncate(match[0], 300);
    }
  }
  return "Continue from the last known state; check the live task plan for pending steps.";
}

/**
 * Compact messages using 3-stage Head/Torso/Tail strategy.
 * @param {Array} messages - Full message history
 * @param {Object} opts - Options
 * @param {number} opts.tailTokenBudget - Token budget for Tail (default: 16000)
 * @param {number} opts.maxTotalTokens - Model context limit (default: 65536)
 * @param {Object} opts.taskPlan - Current task plan to inject
 * @param {number} opts.compactionCount - Number of times compaction has run this turn (for anti-loop)
 * @returns {Object} - { messages, compactionCount, tokensDropped, note }
 */
function compactMessages(messages, { tailTokenBudget = 0, maxTotalTokens = 65536, taskPlan = null, compactionCount = 0 } = {}) {
  const originalTokens = messages.reduce((sum, m) => sum + estimateTokens(JSON.stringify(m)), 0);
  
  // Anti-loop guard: max 2 compactions per turn
  if (compactionCount >= 2) {
    return {
      messages,
      compactionCount,
      tokensDropped: 0,
      note: "Compaction skipped: maximum 2 compactions per turn reached (anti-loop guard)",
    };
  }

  // Stage 1: cheap pre-pass - clear bulky old tool outputs into tombstones (keeps tool names/status)
  let pruned = pruneToolOutputs(messages, { protectRecentChars: 24000, minChars: 600 }).messages;
  if (pruned === messages || pruned.every((m, i) => m === messages[i])) pruned = pruneOldToolOutputs(messages, { keepRecent: 6 });
  const afterPruneTokens = pruned.reduce((sum, m) => sum + estimateTokens(JSON.stringify(m)), 0);
  
  // If pruning alone got us under 75%, we're done
  const threshold = maxTotalTokens * 0.75;
  if (afterPruneTokens <= threshold) {
    return {
      messages: pruned,
      compactionCount: compactionCount + 1,
      tokensDropped: originalTokens - afterPruneTokens,
      note: "Stage 1 prune only: old tool outputs truncated",
    };
  }

  // Stage 2: Head/Torso/Tail split with Torso summarization
  const { head, torso, tail, headTokens, torsoTokens, tailTokens } = splitHeadTorsoTail(pruned, { tailTokenBudget, maxTotalTokens });
  
  if (torso.length === 0) {
    return {
      messages: pruned,
      compactionCount: compactionCount + 1,
      tokensDropped: originalTokens - afterPruneTokens,
      note: "No torso to compact; pruned messages returned",
    };
  }

  // Summarize the torso
  const summary = summarizeTorso(torso, taskPlan);
  const summaryTokens = estimateTokens(summary);
  
  // Build new message array: Head + Summary + Tail
  const summaryMsg = {
    role: "system",
    text: summary,
  };

  const compacted = [...head, summaryMsg, ...tail];
  const compactedTokens = compacted.reduce((sum, m) => sum + estimateTokens(JSON.stringify(m)), 0);
  const tokensDropped = originalTokens - compactedTokens;
  const dropPct = originalTokens > 0 ? (tokensDropped / originalTokens) * 100 : 0;

  // Anti-loop guard: must drop at least 20% tokens
  if (dropPct < 20) {
    return {
      messages: pruned,
      compactionCount: compactionCount + 1,
      tokensDropped: originalTokens - afterPruneTokens,
      note: `Compaction aborted: token reduction ${dropPct.toFixed(1)}% < 20% (anti-loop guard)`,
    };
  }

  return {
    messages: compacted,
    compactionCount: compactionCount + 1,
    tokensDropped,
    note: `Compaction complete: ${originalTokens} -> ${compactedTokens} tokens (${dropPct.toFixed(1)}% reduction)`,
  };
}

/**
 * Check if compaction should be triggered proactively.
 * @param {Array} messages - Current message history
 * @param {number} maxTotalTokens - Model context limit
 * @returns {boolean}
 */
function shouldCompactProactively(messages, maxTotalTokens = 65536, triggerPct = 0.75) {
  const pct = Number.isFinite(triggerPct) && triggerPct > 0 && triggerPct <= 1 ? triggerPct : 0.75;
  const totalTokens = messages.reduce((sum, m) => sum + estimateTokens(JSON.stringify(m)), 0);
  return totalTokens > maxTotalTokens * pct;
}

/**
 * Check if an error indicates context length exceeded.
 * @param {Error} error - The error to check
 * @returns {boolean}
 */
function isContextLengthError(error) {
 const msg = String(error?.message ?? error ?? "").toLowerCase();
  const status = error?.status;
 return msg.includes("413") 
   || msg.includes("context_length_exceeded") 
   || msg.includes("context length exceeded")
   || msg.includes("context window")
   || msg.includes("context length")
   || msg.includes("exceeds the context")
   || msg.includes("prompt is too long")
   || msg.includes("token limit")
   || msg.includes("maximum context")
   || msg.includes("too many tokens")
    || msg.includes("request exceeds")
    || (status === 400 && (msg.includes("context") || msg.includes("window") || msg.includes("prompt")));
}

module.exports = {
  pruneOldToolOutputs,
  pruneToolOutputs,
  splitHeadTorsoTail,
  summarizeTorso,
  compactMessages,
  shouldCompactProactively,
  isContextLengthError,
  estimateTokens,
};