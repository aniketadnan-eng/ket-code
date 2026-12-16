"use strict";

const { buildSystemPrompt } = require("./prompt.cjs");
const { createVerifyState } = require("./verify-state.cjs");
const { toolDefsForDepth } = require("./tools.cjs");
const {
  compactOlderMessages,
  normalizePathKey,
  contextTokensFor,
  LOOP_READ_LIMIT,
  KEEP_RECENT_TOOLS,
  KEEP_MIN_CHARS,
} = require("./context.cjs");

const MAX_STEPS = 10;
const DEFAULT_MAX_TOKENS = 8192;
const PARALLEL_READ_TOOLS = new Set(["read_file", "list_dir", "grep", "search_files", "list_files"]);
const PAUSE_MESSAGE = "\n\n[Paused: reached step limit — reply 'continue' to keep going]";

function toolSignature(name, args) {
  let s = "";
  try {
    s = JSON.stringify(args ?? {});
  } catch {
    s = String(args);
  }
  return `${name}:${s}`;
}

async function runSingleTool(tc, gateway, verify, toolResults, emit, breaker, readCounts) {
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

  // Loop guard: reading the same path 3+ times without an edit adds a short nudge.
  if (readCounts) {
    const key = normalizePathKey(tc.args?.path ?? tc.args?.file_path ?? "");
    if (tc.name === "read_file" && res.ok) {
      const count = (readCounts.get(key) || 0) + 1;
      readCounts.set(key, count);
      if (count >= LOOP_READ_LIMIT) {
        const nudge = `You have read ${tc.args?.path || "(path)"} ${count} times this turn without editing it. Proceed with the change or answer now.`;
        res.nudge = nudge;
        if (typeof res.content === "string") res.content = `${res.content}\n\n[nudge: ${nudge}]`;
      }
    } else if ((tc.name === "edit_file" || tc.name === "write_file") && res.ok) {
      readCounts.delete(key);
    }
  }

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
  gateway,
  callModel,
  onEvent = () => {},
  signal,
  maxSteps = MAX_STEPS,
  depth = 0,
  maxTokens = DEFAULT_MAX_TOKENS,
  contextTokens,
  images = [],
  skillsCatalog = "",
  skillBodies = [],
}) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const userImages = (Array.isArray(images) ? images : [])
    .filter((img) => img && img.mime && img.data)
    .map((img) => ({ mime: String(img.mime), data: String(img.data) }));
  const effectiveContextTokens = contextTokens ?? contextTokensFor(null);

  // Track prose across tool steps so consecutive steps never glue together.
  let turnEmittedText = false;
  let lastTurnChar = "";

  if (signal?.aborted) {
    return { ok: false, aborted: true, text: "", toolResults: [] };
  }

  const systemPrompt = buildSystemPrompt({ mode, projectDir, fullAccess, skillsCatalog });
  const verify = createVerifyState();
  const breaker = new Map();
  const readCounts = new Map();
  const tools = toolDefsForDepth(depth);
  const messages = [
    ...(history || [])
      .filter((m) => m && (m.role === "user" || m.role === "assistant" || m.role === "tool" || m.role === "system"))
      .map((m) => ({
        role: m.role,
        content: m.text ?? m.content ?? "",
        ...(m.role === "tool" ? { name: m.name, toolCallId: m.toolCallId } : {}),
        ...(Array.isArray(m.images) && m.images.length ? { images: m.images } : {}),
        ...(Array.isArray(m.toolCalls) && m.toolCalls.length ? { toolCalls: m.toolCalls } : {}),
      })),
    { role: "user", content: userText, text: userText, ...(userImages.length ? { images: userImages } : {}) },
  ];

  // Loaded skill bodies are pinned so compaction keeps them for the whole turn.
  const skillMessages = (Array.isArray(skillBodies) ? skillBodies : [])
    .filter((sk) => sk && sk.name)
    .map((sk) => {
      const content = `--- Skill: ${sk.name} ---\n${String(sk.body ?? "")}`;
      return { role: "system", content, text: content, pinned: true, skill: String(sk.name) };
    });
  if (skillMessages.length) {
    const userIdx = messages.length - 1;
    messages.splice(userIdx, 0, ...skillMessages);
  }

  const toolResults = [];
  let finalText = "";
  let totalUsage = null;
  let steps = 0;
  let lastError = null;
  let finished = false;
  let truncated = false;
  let emptyReplies = 0;
  let lastStepHadToolCalls = false;

  while (steps < maxSteps) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, text: finalText, toolResults };
    }
    steps += 1;

    let streamedThisStep = false;
    const reply = await callModel({
      messages: compactOlderMessages(messages, { contextTokens: effectiveContextTokens }),
      systemPrompt,
      tools,
      signal,
      depth,
      maxTokens,
      onEvent: emit,
      onTextDelta: (delta) => {
        if (!delta) return;
        if (turnEmittedText && !streamedThisStep && lastTurnChar !== "\n") {
          emit({ token: "\n\n", textDelta: "\n\n" });
        }
        streamedThisStep = true;
        turnEmittedText = true;
        lastTurnChar = String(delta).slice(-1);
        emit({ token: delta, textDelta: delta });
      },
    });

    if (reply?.usage) totalUsage = reply.usage;
    const text = String(reply?.text || "");
    const calls = Array.isArray(reply?.toolCalls) ? reply.toolCalls : [];
    lastStepHadToolCalls = calls.length > 0;

    if (reply?.error) {
      lastError = text;
      finalText = text;
      if (!streamedThisStep) emit({ error: text });
      finished = true;
      break;
    }

    if (reply?.stop === "length" || reply?.finishReason === "length") {
      // Output cut off at max_tokens: show it clearly, never accept it as a final answer.
      const notice = "Response cut off at the output token limit (finish_reason=length).";
      lastError = notice;
      const visible = `[${notice}]`;
      finalText = text.trim() ? `${text}\n\n${visible}` : visible;
      if (streamedThisStep) emit({ token: `\n\n${visible}`, textDelta: `\n\n${visible}` });
      else emit({ token: finalText, textDelta: finalText });
      emit({ stage: "Truncated", note: notice });
      emit({ error: notice });
      truncated = true;
      finished = true;
      break;
    }

    if (calls.length === 0) {
      finalText = text;
      finished = true;
      if (!text.trim()) emptyReplies += 1;
      const nudge = verify.checkNudge({ hadToolCallsInTurn: toolResults.length > 0, text });
      if (nudge.shouldNudge && steps < maxSteps) {
        messages.push({ role: "assistant", content: text, text });
        messages.push({ role: "user", content: nudge.prompt, text: nudge.prompt });
        emit({ stage: "Verify", note: `Auto-nudge: ${nudge.reason}` });
        finished = false;
        continue;
      }
      if (!streamedThisStep && text.trim()) {
        if (turnEmittedText && lastTurnChar !== "\n") {
          emit({ token: "\n\n", textDelta: "\n\n" });
        }
        turnEmittedText = true;
        lastTurnChar = text.slice(-1);
        emit({ token: text, textDelta: text });
      }
      break;
    }

    messages.push({ role: "assistant", content: text, text, toolCalls: calls });

    const allReadOnly = calls.length > 1 && calls.every((tc) => PARALLEL_READ_TOOLS.has(tc.name));
    if (allReadOnly) {
      const toolMsgs = await Promise.all(
        calls.map((tc) => runSingleTool(tc, gateway, verify, toolResults, emit, breaker, readCounts))
      );
      messages.push(...toolMsgs);
    } else {
      for (const tc of calls) {
        if (signal?.aborted) {
          return { ok: false, aborted: true, text: finalText, toolResults };
        }
        const toolMsg = await runSingleTool(tc, gateway, verify, toolResults, emit, breaker, readCounts);
        messages.push(toolMsg);
      }
    }
  }

  const stopped = !finished && steps >= maxSteps;
  if (stopped) {
    const pauseText = lastTurnChar === "\n" ? PAUSE_MESSAGE.replace(/^\n\n/, "") : PAUSE_MESSAGE;
    finalText = `${finalText}${pauseText}`;
    emit({ stage: "Paused", note: "Reached step limit — paused", steps, maxSteps });
    emit({ token: pauseText, textDelta: pauseText });
    emit({ done: true });
  }

  return {
    ok: !lastError,
    text: finalText,
    error: lastError || undefined,
    toolResults,
    steps,
    stopped,
    truncated,
    emptyReplies,
    lastStepHadToolCalls,
    usage: totalUsage,
    editedCount: verify.editedCount,
    isVerified: verify.isVerified,
  };
}

module.exports = {
  runCoreLoop,
  MAX_STEPS,
  DEFAULT_MAX_TOKENS,
  compactOlderMessages,
  PARALLEL_READ_TOOLS,
  toolSignature,
  PAUSE_MESSAGE,
  KEEP_RECENT_TOOLS,
  KEEP_MIN_CHARS,
};
