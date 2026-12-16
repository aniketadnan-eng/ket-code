"use strict";

const { buildSystemPrompt } = require("./prompt.cjs");
const { createVerifyState } = require("./verify-state.cjs");
const { toolDefsForDepth } = require("./tools.cjs");

const MAX_STEPS = 10;
const PARALLEL_READ_TOOLS = new Set(["read_file", "list_dir", "grep", "search_files", "list_files"]);
const COMPACTABLE_TOOLS = new Set(["read_file", "grep", "search_files"]);

/**
 * Keep the latest 8 messages verbatim; compact older bulky read/search tool results
 * in-memory to concise stubs so free cloud models stay sharp inside their context window.
 * User goal messages are never touched.
 */
function compactOlderMessages(messages, keepRecent = 8) {
  if (messages.length <= keepRecent) return messages;
  const cutoff = messages.length - keepRecent;
  return messages.map((m, idx) => {
    if (idx >= cutoff || m.role !== "tool" || !COMPACTABLE_TOOLS.has(m.name)) return m;
    const content = String(m.content ?? m.text ?? "");
    if (content.length <= 300) return m;
    return {
      ...m,
      content: `[compacted ${m.name} result: ${content.length} chars]`,
      text: `[compacted ${m.name} result: ${content.length} chars]`,
    };
  });
}

function toolSignature(name, args) {
  let s = "";
  try {
    s = JSON.stringify(args ?? {});
  } catch {
    s = String(args);
  }
  return `${name}:${s}`;
}

async function runSingleTool(tc, gateway, verify, toolResults, emit, breaker) {
  const sig = toolSignature(tc.name, tc.args);
  const seen = breaker.get(sig) || 0;
  breaker.set(sig, seen + 1);
  if (seen >= 2) {
    const res = {
      ok: false,
      error: `Repeat-call breaker: '${tc.name}' was already called twice with the same arguments. Use a different approach or answer now.`,
    };
    verify.recordToolCall(tc.name, tc.args, res);
    const entry = { name: tc.name, args: tc.args, result: res };
    toolResults.push(entry);
    emit({ tool: { id: tc.id, name: tc.name, args: tc.args, state: "done", result: res } });
    return { role: "tool", name: tc.name, toolCallId: tc.id, content: JSON.stringify(res) };
  }

  emit({ tool: { id: tc.id, name: tc.name, args: tc.args, state: "running" } });
  let res;
  try {
    res = await gateway.execute(tc.name, tc.args);
  } catch (err) {
    res = { ok: false, error: `Tool '${tc.name}' threw: ${err?.message || String(err)}` };
  }
  if (!res || typeof res !== "object") res = { ok: false, error: `Tool '${tc.name}' returned no result` };
  verify.recordToolCall(tc.name, tc.args, res);
  const entry = { name: tc.name, args: tc.args, result: res };
  toolResults.push(entry);
  emit({ tool: { id: tc.id, name: tc.name, args: tc.args, state: "done", result: res } });
  return {
    role: "tool",
    name: tc.name,
    toolCallId: tc.id,
    content: JSON.stringify(res),
  };
}

/**
 * Lean streaming tool loop capped at MAX_STEPS per pass.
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
  const breaker = new Map();
  const tools = toolDefsForDepth(depth);
  const messages = [
    ...(history || [])
      .filter((m) => m && (m.role === "user" || m.role === "assistant" || m.role === "tool" || m.role === "system"))
      .map((m) => ({
        role: m.role,
        content: m.text ?? m.content ?? "",
        ...(m.role === "tool" ? { name: m.name, toolCallId: m.toolCallId } : {}),
        ...(Array.isArray(m.toolCalls) && m.toolCalls.length ? { toolCalls: m.toolCalls } : {}),
      })),
    { role: "user", content: userText, text: userText },
  ];

  const toolResults = [];
  let finalText = "";
  let totalUsage = null;
  let steps = 0;
  let lastError = null;

  while (steps < maxSteps) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, text: finalText, toolResults };
    }
    steps += 1;

    let streamedThisStep = false;
    const reply = await callModel({
      messages: compactOlderMessages(messages),
      systemPrompt,
      tools,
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

    if (reply?.error) {
      lastError = text;
      finalText = text;
      if (!streamedThisStep) emit({ error: text });
      break;
    }

    if (calls.length === 0) {
      finalText = text;
      const nudge = verify.checkNudge({ hadToolCallsInTurn: toolResults.length > 0, text });
      if (nudge.shouldNudge && steps < maxSteps) {
        messages.push({ role: "assistant", content: text, text });
        messages.push({ role: "user", content: nudge.prompt, text: nudge.prompt });
        emit({ stage: "Verify", note: `Auto-nudge: ${nudge.reason}` });
        continue;
      }
      if (!streamedThisStep && text.trim()) {
        emit({ token: text, textDelta: text });
      }
      break;
    }

    messages.push({ role: "assistant", content: text, text, toolCalls: calls });

    const allReadOnly = calls.length > 1 && calls.every((tc) => PARALLEL_READ_TOOLS.has(tc.name));
    if (allReadOnly) {
      const toolMsgs = await Promise.all(
        calls.map((tc) => runSingleTool(tc, gateway, verify, toolResults, emit, breaker))
      );
      messages.push(...toolMsgs);
    } else {
      for (const tc of calls) {
        if (signal?.aborted) {
          return { ok: false, aborted: true, text: finalText, toolResults };
        }
        const toolMsg = await runSingleTool(tc, gateway, verify, toolResults, emit, breaker);
        messages.push(toolMsg);
      }
    }
  }

  return {
    ok: !lastError,
    text: finalText,
    error: lastError || undefined,
    toolResults,
    steps,
    stopped: steps >= maxSteps,
    usage: totalUsage,
    editedCount: verify.editedCount,
    isVerified: verify.isVerified,
  };
}

module.exports = { runCoreLoop, MAX_STEPS, compactOlderMessages, PARALLEL_READ_TOOLS, toolSignature };
