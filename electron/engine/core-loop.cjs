"use strict";

const { buildSystemPrompt } = require("./prompt.cjs");
const { createVerifyState } = require("./verify-state.cjs");

const MAX_STEPS = 10;
const PARALLEL_READ_TOOLS = new Set(["read_file", "list_dir", "grep", "search_files", "list_files"]);
const COMPACTABLE_TOOLS = new Set(["read_file", "grep", "search_files"]);

/**
 * Keep the latest 4 turns verbatim; compact older bulky read/search tool results
 * in-memory to concise stubs so free cloud models stay sharp inside their context window.
 */
function compactOlderMessages(messages, keepRecent = 8) {
  if (messages.length <= keepRecent) return messages;
  const cutoff = messages.length - keepRecent;
  return messages.map((m, idx) => {
    if (idx >= cutoff || m.role !== "tool" || !COMPACTABLE_TOOLS.has(m.name)) return m;
    const content = String(m.content || "");
    if (content.length <= 300) return m;
    return {
      ...m,
      content: `[compacted ${m.name} result: ${content.length} chars]`,
    };
  });
}

async function runSingleTool(tc, gateway, verify, toolResults, emit) {
  emit({ tool: { name: tc.name, args: tc.args, state: "running" } });
  const res = await gateway.execute(tc.name, tc.args);
  verify.recordToolCall(tc.name, tc.args, res);
  const entry = { name: tc.name, args: tc.args, result: res };
  toolResults.push(entry);
  emit({ tool: { name: tc.name, args: tc.args, state: "done", result: res } });
  return {
    role: "tool",
    name: tc.name,
    toolCallId: tc.id,
    content: JSON.stringify(res),
  };
}

/**
 * Lean streaming tool loop capped at 10 steps per pass (fixing B5).
 * Runs pure read-only tool batches in parallel via Promise.all,
 * and mutating/shell tools sequentially in order.
 */
async function runCoreLoop({
  userText = "",
  history = [],
  mode = "ask",
  projectDir = process.cwd(),
  fullAccess = false,
  modelLabel = "default",
  tierId = "cloud",
  tierLabel = "Free Cloud",
  gateway,
  callModel,
  onEvent = () => {},
  signal,
  maxSteps = MAX_STEPS,
  depth = 0,
}) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  emit({ tier: { id: tierId, label: tierLabel, model: modelLabel } });

  if (signal?.aborted) {
    return { ok: false, aborted: true, text: "", toolResults: [] };
  }

  const systemPrompt = buildSystemPrompt({ mode, projectDir, fullAccess });
  const verify = createVerifyState();
  const messages = [
    ...history.map((m) => ({ role: m.role, content: m.text ?? m.content ?? "" })),
    { role: "user", content: userText },
  ];

  const toolResults = [];
  let finalText = "";
  let totalUsage = null;
  let steps = 0;

  while (steps < maxSteps) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, text: finalText, toolResults };
    }
    steps += 1;

    let streamedThisStep = false;
    const reply = await callModel({
      messages: compactOlderMessages(messages),
      systemPrompt,
      signal,
      depth,
      onTextDelta: (delta) => {
        if (delta) {
          streamedThisStep = true;
          emit({ token: delta, textDelta: delta });
        }
      },
    });

    if (reply?.usage) totalUsage = reply.usage;
    const text = String(reply?.text || "");
    const calls = Array.isArray(reply?.toolCalls) ? reply.toolCalls : [];

    if (calls.length === 0) {
      finalText = text;
      const nudge = verify.checkNudge({ hadToolCallsInTurn: toolResults.length > 0, text });
      if (nudge.shouldNudge && steps < maxSteps) {
        messages.push({ role: "assistant", content: text });
        messages.push({ role: "user", content: nudge.prompt });
        emit({ stage: "Verify", note: `Auto-nudge: ${nudge.reason}` });
        continue;
      }
      if (!streamedThisStep && text.trim()) {
        emit({ token: text, textDelta: text });
      }
      break;
    }

    messages.push({ role: "assistant", content: text, toolCalls: calls });

    const allReadOnly = calls.length > 1 && calls.every((tc) => PARALLEL_READ_TOOLS.has(tc.name));
    if (allReadOnly) {
      const toolMsgs = await Promise.all(
        calls.map((tc) => runSingleTool(tc, gateway, verify, toolResults, emit))
      );
      messages.push(...toolMsgs);
    } else {
      for (const tc of calls) {
        if (signal?.aborted) {
          return { ok: false, aborted: true, text: finalText, toolResults };
        }
        const toolMsg = await runSingleTool(tc, gateway, verify, toolResults, emit);
        messages.push(toolMsg);
      }
    }
  }

  return {
    ok: true,
    text: finalText,
    toolResults,
    steps,
    stopped: steps >= maxSteps,
    usage: totalUsage,
    editedCount: verify.editedCount,
    isVerified: verify.isVerified,
  };
}

module.exports = { runCoreLoop, MAX_STEPS, compactOlderMessages, PARALLEL_READ_TOOLS };
