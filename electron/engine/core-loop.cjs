"use strict";

const { buildSystemPrompt } = require("./prompt.cjs");
const { createVerifyState } = require("./verify-state.cjs");

const MAX_STEPS = 10;

/**
 * Lean streaming tool loop capped at 10 steps per pass (fixing B5).
 *
 * `callModel` signature:
 *   async ({ messages, systemPrompt, signal, onTextDelta }) =>
 *     { text: string, toolCalls?: Array<{ id?: string, name: string, args: any }>, usage?: object }
 */
async function runCoreLoop({
  userText = "",
  history = [],
  mode = "ask",
  projectDir = process.cwd(),
  fullAccess = false,
  modelLabel = "default",
  gateway,
  callModel,
  onEvent = () => {},
  signal,
  maxSteps = MAX_STEPS,
}) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  emit({ tier: { id: "v2", label: "Engine v2", model: modelLabel } });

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

    const reply = await callModel({
      messages,
      systemPrompt,
      signal,
      onTextDelta: (delta) => emit({ textDelta: delta }),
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
      break;
    }

    messages.push({ role: "assistant", content: text, toolCalls: calls });

    for (const tc of calls) {
      if (signal?.aborted) {
        return { ok: false, aborted: true, text: finalText, toolResults };
      }
      emit({ tool: { name: tc.name, args: tc.args, state: "running" } });
      const res = await gateway.execute(tc.name, tc.args);
      verify.recordToolCall(tc.name, tc.args, res);
      const entry = { name: tc.name, args: tc.args, result: res };
      toolResults.push(entry);
      emit({ tool: { name: tc.name, args: tc.args, state: "done", result: res } });
      messages.push({
        role: "tool",
        name: tc.name,
        toolCallId: tc.id,
        content: JSON.stringify(res),
      });
    }
  }

  return {
    ok: true,
    text: finalText,
    toolResults,
    steps,
    stopped: steps >= maxSteps,
    usage: totalUsage,
  };
}

module.exports = { runCoreLoop, MAX_STEPS };
