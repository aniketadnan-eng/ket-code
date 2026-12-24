"use strict";

const { buildSystemPrompt, promptPrefixHash } = require("./prompt.cjs");
const { filterToolsByAllowlist } = require("./strategy.cjs");
const { createVerifyState } = require("./verify-state.cjs");
let _checkUnplannedBailout = null;
try { _checkUnplannedBailout = require("../breakers.cjs").checkUnplannedBailout; } catch { _checkUnplannedBailout = null; }
const { toolDefsForDepth } = require("./tools.cjs");
const {
  compactOlderMessages,
  compactMessagesForBudget,
  estimateContextTokens,
  normalizePathKey,
  contextTokensFor,
  LOOP_READ_LIMIT,
  KEEP_RECENT_TOOLS,
  KEEP_MIN_CHARS,
} = require("./context.cjs");
const { isContextLengthError } = require("../compaction.cjs");
const { normalizeToolHistory } = require("./history.cjs");
const { hasNamedIslamicSource, ISLAMIC_BLOCK, ISLAMIC_SOURCE_RULE } = require("./handoff.cjs");
const { stripSpecialTokens, extractToolCallsFromText } = require("./parse.cjs");
const { checkAntiFabrication, checkPostToolTruth } = require("../breakers.cjs");
const { loadLearnings, capture: captureLearning, lessonForGuard } = require("../learnings.cjs");

const MAX_STEPS = 10;
const DEFAULT_MAX_TOKENS = 2048;
const IMAGE_PROMPT_RULE = 'Describe only what is visible. If something is not visible, say "not visible" instead of guessing.';
const PARALLEL_READ_TOOLS = new Set(["read_file", "list_dir", "grep", "glob", "search_files", "list_files"]);
// Warn the model this many steps before the limit so it can wrap up.
const STEP_WARNING_MARGIN = 2;
const STEP_WARNING_NOTICE = (steps, maxSteps) =>
  `[SYSTEM NOTICE — step budget] You have used ${steps} of ${maxSteps} steps. Start wrapping up: do not start new exploration, and finish with a final answer using the results you already have.`;
// One toolless call at the limit asks for the final answer (same idea as Hermes handle_max_iterations).
const STEP_LIMIT_PROMPT = (maxSteps) =>
  `You have reached the step limit (${maxSteps} steps). Give your final answer now using what you have so far. Do not call any more tools.`;
const STEP_LIMIT_FALLBACK = (maxSteps) =>
  `I reached the step limit (${maxSteps} steps) before finishing. Reply 'continue' to keep going.`;

function toolSignature(name, args) {
  let s = "";
  try {
    s = JSON.stringify(args ?? {});
  } catch {
    s = String(args);
  }
  return `${name}:${s}`;
}

function safeEventLog(eventLog, event, fields) {
  if (!eventLog || typeof eventLog.log !== "function") return;
  try {
    eventLog.log(event, fields);
  } catch {
    /* logging must never break the loop */
  }
}

function logModelCall(eventLog, reply, { maxTokens, durationMs, callError }) {
  if (!eventLog) return;
  if (callError) {
    safeEventLog(eventLog, "model_call", {
      provider: "model",
      requested_model: null,
      returned_model: null,
      max_tokens: maxTokens,
      finish_reason: null,
      duration_ms: durationMs,
      http_status: callError.status ?? callError.httpStatus ?? null,
      usage: null,
      ok: false,
      error: String(callError.message || callError),
    });
    return;
  }

  const attempts = Array.isArray(reply?.attempts) ? reply.attempts : null;
  if (attempts && attempts.length) {
    for (const a of attempts) {
      const fields = {
        provider: a.provider ?? "model",
        tier: a.tier ?? null,
        requested_model: a.requested_model ?? null,
        returned_model: a.returned_model ?? null,
        max_tokens: a.max_tokens ?? maxTokens,
        finish_reason: a.finish_reason ?? null,
        duration_ms: Number.isFinite(a.duration_ms) ? a.duration_ms : durationMs,
        http_status: a.http_status ?? null,
        usage: a.usage ?? null,
        ok: a.ok !== false,
      };
      if (a.error) fields.error = String(a.error);
      safeEventLog(eventLog, "model_call", fields);
    }
    for (const f of Array.isArray(reply.fallbacks) ? reply.fallbacks : []) {
      safeEventLog(eventLog, "fallback", {
        from_provider: f.from_provider ?? null,
        from_model: f.from_model ?? null,
        to_provider: f.to_provider ?? null,
        to_model: f.to_model ?? null,
        reason: f.reason ? String(f.reason) : null,
      });
    }
    return;
  }

  const fields = {
    provider: reply?.provider ?? reply?.tier ?? "model",
    requested_model: reply?.requestedModel ?? reply?.requested_model ?? null,
    returned_model: reply?.model ?? reply?.responseModel ?? reply?.response_model ?? null,
    max_tokens: maxTokens,
    finish_reason: reply?.finishReason ?? reply?.finish_reason ?? reply?.stop ?? null,
    duration_ms: durationMs,
    http_status: reply?.httpStatus ?? reply?.http_status ?? reply?.status ?? null,
    usage: reply?.usage ?? null,
    ok: !reply?.error,
  };
  if (reply?.error) fields.error = typeof reply.error === "string" ? reply.error : "model returned an error";
  safeEventLog(eventLog, "model_call", fields);
}

async function runSingleTool(tc, gateway, verify, toolResults, emit, breaker, readCounts, loopGuard, signal) {
  const startedAt = Date.now();
  const sig = toolSignature(tc.name, tc.args);

  if (tc.name === "run_command" && loopGuard?.failedCommands?.has(sig)) {
    const res = {
      ok: false,
      error: "Repeated shell command stopped: the exact command already failed this turn. Inspect its exit code and error output, fix the command/input, or try a different verification route; do not re-run it unchanged.",
    };
    verify.recordToolCall(tc.name, tc.args, res);
    toolResults.push({ name: tc.name, args: tc.args, result: res });
    emit({ tool: { id: tc.id, name: tc.name, args: tc.args, state: "done", result: res, durationMs: 0 } });
    return { role: "tool", name: tc.name, toolCallId: tc.id, content: JSON.stringify(res) };
  }

  // A-B-A-B cycle steer: the current batch repeats an earlier batch for the 3rd time.
  if (loopGuard && loopGuard.cycleSteer) {
    const period = loopGuard.cyclePeriod || 1;
    const res = {
      ok: false,
      error: `Tool loop steer: identical_cycle; count=${period * 3}; You have now repeated the same cycle of ${period} tool calls (ending with ${tc.name}) 3 times with identical arguments and identical results. Do not repeat the batch — change arguments, use a different tool, or proceed with what you have.`,
    };
    verify.recordToolCall(tc.name, tc.args, res);
    const entry = { name: tc.name, args: tc.args, result: res };
    toolResults.push(entry);
    emit({ tool: { id: tc.id, name: tc.name, args: tc.args, state: "done", result: res, durationMs: Date.now() - startedAt } });
    return { role: "tool", name: tc.name, toolCallId: tc.id, content: JSON.stringify(res) };
  }

  const countsSource = loopGuard ? loopGuard.exactCounts : breaker;
  const seen = countsSource.get(sig) || 0;
  countsSource.set(sig, seen + 1);
  if (seen >= 2) {
    const tags = [];
    if (loopGuard && loopGuard.failureStreakCount >= 2) tags.push("repeated_failures");
    if (loopGuard && loopGuard.identicalCount >= 2) tags.push("identical_result");
    const tagText = tags.length ? ` [Tool loop steer: ${tags.join(", ")};]` : "";
    const res = {
      ok: false,
      error: `Repeat-call breaker: '${tc.name}' was already called twice with the same arguments. Use a different approach or answer now.${tagText}`,
      content: tagText ? `[Tool loop steer: ${tags.join(", ")};]` : undefined,
    };
    if (res.content === undefined) delete res.content;
    verify.recordToolCall(tc.name, tc.args, res);
    const entry = { name: tc.name, args: tc.args, result: res };
    toolResults.push(entry);
    emit({ tool: { id: tc.id, name: tc.name, args: tc.args, state: "done", result: res, durationMs: Date.now() - startedAt } });
    return { role: "tool", name: tc.name, toolCallId: tc.id, content: JSON.stringify(res) };
  }

  emit({ tool: { id: tc.id, name: tc.name, args: tc.args, state: "running" } });
  let res;
  let timeoutTimer = null;
  try {
    // run_command carries its own (killing) timeout; give the outer guard a little more room.
    const asked = tc.name === "run_command" ? Number(tc.args?.timeout_ms) : 0;
    const toolTimeoutMs = asked > 0 ? Math.min(asked, 600000) + 10000 : 130000;
    res = await Promise.race([
      gateway.execute(tc.name, tc.args, { signal }),
      new Promise((_, reject) => { timeoutTimer = setTimeout(() => reject(new Error(`Tool '${tc.name}' timed out after ${Math.round(toolTimeoutMs / 1000)}s`)), toolTimeoutMs); }),
    ]);
  } catch (err) {
    res = { ok: false, error: `Tool '${tc.name}' threw: ${err?.message || String(err)}` };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
  if (!res || typeof res !== "object") res = { ok: false, error: `Tool '${tc.name}' returned no result` };

  if (tc.name === "run_command" && loopGuard?.failedCommands) {
    if (res.ok === false) loopGuard.failedCommands.add(sig);
    else loopGuard.failedCommands.delete(sig);
  }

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

  const MUTATING_TOOLS = new Set(["write_file", "edit_file", "patch", "apply_patch"]);

  // Repeated-failure steer: 3 failures in a row for the same tool.
  let serializedRes;
  if (loopGuard) {
    if (res.ok === false) {
      if (loopGuard.failureStreakTool === tc.name) loopGuard.failureStreakCount += 1;
      else {
        loopGuard.failureStreakTool = tc.name;
        loopGuard.failureStreakCount = 1;
      }
      if (loopGuard.failureStreakCount >= 3) {
        const note = `Tool loop steer: repeated_failures; count=${loopGuard.failureStreakCount}; ${tc.name} has failed ${loopGuard.failureStreakCount} times this turn. Stop retrying the same failing tool path and choose a different approach.`;
        if (typeof res.content === "string") res.content = `${res.content}\n\n[${note}]`;
        else res.content = `[${note}]`;
      }
    } else {
      loopGuard.failureStreakTool = null;
      loopGuard.failureStreakCount = 0;
    }

    // Identical-result steer: 3 identical (tool, args, result) calls in a row.
    const resultHash = JSON.stringify(res);
    serializedRes = resultHash;
    if (sig === loopGuard.identicalSig && resultHash === loopGuard.identicalResultHash) {
      loopGuard.identicalCount += 1;
    } else {
      loopGuard.identicalSig = sig;
      loopGuard.identicalResultHash = resultHash;
      loopGuard.identicalCount = 1;
    }
    if (loopGuard.identicalCount >= 3) {
      const note = `Tool loop steer: identical_result; count=${loopGuard.identicalCount}; this is the ${loopGuard.identicalCount}th consecutive identical call to ${tc.name} with identical arguments returning the same result. Do not repeat it — change arguments, use a different tool, or proceed with what you have.`;
      if (typeof res.content === "string") res.content = `${res.content}\n\n[${note}]`;
      else res.content = `[${note}]`;
      serializedRes = undefined;
    }
  }

  // A successful edit resets repeat, cycle, and failure counters so that
  // repeated test runs or reads after an edit are not treated as a loop.
  if (loopGuard && MUTATING_TOOLS.has(tc.name) && res && res.ok) {
    loopGuard.exactCounts.clear();
    loopGuard.failedCommands?.clear();
    loopGuard.identicalSig = null;
    loopGuard.identicalResultHash = null;
    loopGuard.identicalCount = 0;
    loopGuard.failureStreakTool = null;
    loopGuard.failureStreakCount = 0;
    loopGuard.callHistory = [];
  }

  verify.recordToolCall(tc.name, tc.args, res);
  const entry = { name: tc.name, args: tc.args, result: res };
  toolResults.push(entry);
  emit({ tool: { id: tc.id, name: tc.name, args: tc.args, state: "done", result: res, durationMs: Date.now() - startedAt } });
  return {
    role: "tool",
    name: tc.name,
    toolCallId: tc.id,
    content: serializedRes ?? JSON.stringify(res),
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
  reasoningEffort = "none",
  contextTokens,
  images = [],
  skillsCatalog = "",
  skillsCatalogCap = 8000,
  skillBodies = [],
  profileBlock = "",
  // Optional local-model summarizer: async (text) => summary. Only used on long tool loops.
  summarizeOlder = null,
  eventLog = null,
  disableTools = false,
  toolAllowlist = null,
  extraTools = [],
  systemPromptExtra = "",
  weakModel = false,
  modelLabel = "",
  requiresNamedSource = false,
  homeDir,
}) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const userImages = (Array.isArray(images) ? images : [])
    .filter((img) => img && img.mime && img.data)
    .map((img) => ({ mime: String(img.mime), data: String(img.data) }));
  const userMessageText = userImages.length
    ? `${userText}${userText.trim() ? "\n\n" : ""}${IMAGE_PROMPT_RULE}`
    : userText;
  const effectiveContextTokens = contextTokens ?? contextTokensFor(null);

  // Track prose across tool steps so consecutive steps never glue together.
  let turnEmittedText = false;
  let lastTurnChar = "";

  if (signal?.aborted) {
    return { ok: false, aborted: true, text: "", toolResults: [], toolHistory: [] };
  }

  // Hermes-style learning: recall past lessons and (optionally) a small-model steer, then
  // append them so every loop sees them. Captured lessons come from grounding corrections.
  let extraPrompt = String(systemPromptExtra || "");
  const lessons = loadLearnings({ projectDir, homeDir });
  if (lessons.length) {
    extraPrompt += "\n\n# Lessons from past runs (apply these automatically)\n" +
      lessons.slice(-12).map((l) => `- ${l.text}`).join("\n");
  }
  if (weakModel) {
    extraPrompt += "\n\n# Small-model mode\nYou are a compact model. Verify every factual claim with a real tool result before stating it. Break multi-step work into <=3-step chunks via task_plan. Prefer running a command to confirm an outcome over assuming it. If unsure, read or search first — never guess.";
  }
  if (requiresNamedSource) {
    extraPrompt += "\nn# Islamic ruling rule\n" + ISLAMIC_SOURCE_RULE;
  }
  const systemPrompt = buildSystemPrompt({ mode, projectDir, fullAccess, skillsCatalog, skillsCatalogCap, profileBlock, extraPrompt, tierLabel: "local", modelId: modelLabel || "unknown", ...(homeDir ? { homeDir } : {}) });
  // Cloud models never receive personal profile/memory/persona blocks — local models only.
  const systemPromptCloud = buildSystemPrompt({ mode, projectDir, fullAccess, skillsCatalog, skillsCatalogCap, profileBlock: "", extraPrompt, includePersonal: false, tierLabel: "cloud", modelId: modelLabel || "unknown", ...(homeDir ? { homeDir } : {}) });
  safeEventLog(eventLog, "prompt_prefix", { local_hash: promptPrefixHash(systemPrompt), cloud_hash: promptPrefixHash(systemPromptCloud) });
  const verify = createVerifyState();
  const breaker = new Map();
  const readCounts = new Map();
  const loopGuard = {
    callHistory: [],
    exactCounts: new Map(),
    failedCommands: new Set(),
    identicalSig: null,
    identicalResultHash: null,
    identicalCount: 0,
    batchHistory: [],
    cycleSteer: false,
    cyclePeriod: 1,
    failureStreakTool: null,
    failureStreakCount: 0,
  };
  const tools = disableTools ? [] : filterToolsByAllowlist(toolDefsForDepth(depth, extraTools), toolAllowlist);
  const messages = [
    ...(history || [])
      .filter((m) => m && (m.role === "user" || m.role === "assistant" || m.role === "tool" || m.role === "system"))
      .map((m) => ({
        role: m.role,
        content: m.text ?? m.content ?? "",
        ...(m.role === "tool"
          ? { name: m.name ?? m.toolName, toolName: m.toolName ?? m.name, toolCallId: m.toolCallId ?? m.tool_call_id }
          : {}),
        ...(Array.isArray(m.images) && m.images.length ? { images: m.images } : {}),
        ...(Array.isArray(m.toolCalls) && m.toolCalls.length ? { toolCalls: m.toolCalls } : {}),
        ...(m.pinned ? { pinned: true } : {}),
      })),
    { role: "user", content: userMessageText, text: userMessageText, ...(userImages.length ? { images: userImages } : {}) },
  ];

  // Loaded skill bodies are pinned so compaction keeps them for the whole turn.
  const skillMessages = (Array.isArray(skillBodies) ? skillBodies : [])
    .filter((sk) => sk && sk.name)
    .map((sk) => {
      const dirLine = sk.dir ? `Skill folder: ${sk.dir}\n` : "";
      const content = `--- Skill: ${sk.name} ---\n${dirLine}${String(sk.body ?? "")}`;
      return { role: "system", content, text: content, pinned: true, skill: String(sk.name) };
    });
  if (skillMessages.length) {
    const userIdx = messages.length - 1;
    messages.splice(userIdx, 0, ...skillMessages);
  }

  const toolResults = [];
  const turnToolMessages = [];
  const toolHistorySoFar = () => normalizeToolHistory(turnToolMessages);
  let finalText = "";
  let totalUsage = null;
  let steps = 0;
  let lastError = null;
  let finished = false;
  let truncated = false;
  let emptyReplies = 0;
  let lastStepHadToolCalls = false;
  let stepWarned = false;
  let streamedThisStep = false;
  let contextRetryUsed = false;
  let malformedToolRetryUsed = false;
  let lengthContinuationUsed = false;
  let lengthPrefix = "";
  let bailoutNudgeFired = false;
  // Bounded grounding guard: at most ONE truth-correction nudge per turn, so it can
  // never become a correction loop. When it fires, the model must actually run the tool.
  let groundingSteerUsed = false;
  // Islamic source gate: hold the answer until it names a source.
  let sourceHeldText = "";
  let sourceNamed = !requiresNamedSource;
  const emitPlainDelta = (delta) => {
    if (turnEmittedText && !streamedThisStep && lastTurnChar !== "\n") emit({ token: "\n\n", textDelta: "\n\n" });
    streamedThisStep = true;
    turnEmittedText = true;
    lastTurnChar = String(delta).slice(-1);
    emit({ token: delta, textDelta: delta });
  };
  const emitDelta = (delta) => {
    if (!delta) return;
    if (!sourceNamed) {
      sourceHeldText += delta;
      if (!hasNamedIslamicSource(sourceHeldText)) return;
      sourceNamed = true;
      const held = sourceHeldText;
      sourceHeldText = "";
      emitPlainDelta(held);
      return;
    }
    emitPlainDelta(delta);
  };
  const callMessages = (force = false) => compactMessagesForBudget(messages, {
    contextTokens: force ? Math.max(1, Math.floor(effectiveContextTokens * 0.75)) : effectiveContextTokens,
    maxTokens,
    systemPrompt,
    tools,
    force,
  });
  const isContextError = (v) => {
    if (!v) return false;
    if (v.contextLength === true) return true;
    const s = typeof v === "string" ? v : String(v.text ?? v.error ?? v.message ?? "");
    return isContextLengthError(s);
  };

  // Long-task drift guard: when the context grows large, the local summary model compresses
  // older tool output into one pinned "Summary of earlier work" note. Recent results stay
  // intact, so the cloud coder keeps the current state and stays on track. Runs at most once
  // per 5 steps, is one local call at a time, and is skipped when no local summarizer is passed
  // (for example with "use coder"). On failure the loop just continues with normal compaction.
  const SUMMARIZE_EVERY_STEPS = 5;
  const SUMMARIZE_KEEP_TOOL_RESULTS = 8;
  const SUMMARIZE_MAX_INPUT = 12000;
  let summaryStepMark = 0;
  const maybeSummarizeOlder = async () => {
    if (typeof summarizeOlder !== "function") return;
    if (signal?.aborted) return;
    if (steps - summaryStepMark < SUMMARIZE_EVERY_STEPS) return;
    const est = estimateContextTokens(messages, systemPrompt, tools);
    const threshold = Math.max(4000, Math.floor(effectiveContextTokens * 0.45));
    if (est < threshold) return;
    const toolIdxs = [];
    messages.forEach((m, i) => {
      if (m && m.role === "tool" && m.pinned !== true && !m.skill && m.name !== "load_skill") toolIdxs.push(i);
    });
    if (toolIdxs.length <= SUMMARIZE_KEEP_TOOL_RESULTS + 2) return;
    const oldIdxs = toolIdxs.slice(0, toolIdxs.length - SUMMARIZE_KEEP_TOOL_RESULTS);
    const chunks = [];
    let chars = 0;
    for (const i of oldIdxs) {
      const t = String(messages[i].content ?? messages[i].text ?? "");
      if (!t.trim()) continue;
      const room = SUMMARIZE_MAX_INPUT - chars;
      if (room <= 0) break;
      const label = messages[i].name ? `[${messages[i].name}] ` : "";
      const piece = `${label}${t.length > room ? t.slice(0, room) : t}`;
      chunks.push(piece);
      chars += piece.length;
    }
    if (!chunks.length) return;
    summaryStepMark = steps;
    emit({ stage: "Summarizing", note: "Local model is compressing older tool output" });
    let summary = "";
    try {
      summary = String((await summarizeOlder(chunks.join("\n\n"))) || "").trim();
    } catch {
      summary = "";
    }
    if (signal?.aborted || !summary) return;
    for (const i of oldIdxs) {
      const m = messages[i];
      const stub = `[older ${m.name || "tool"} result summarized by the local model in the summary note]`;
      messages[i] = { ...m, content: stub, text: stub };
    }
    const note = `--- Summary of earlier work (written by the local summary model; verify before trusting) ---\n${summary.slice(0, 2500)}`;
    // Append at the END of the window so the previous prompt prefix stays byte-identical
    // for KV cache reuse (the model reads the note right before its next step).
    messages.push({
      role: "system",
      content: note,
      text: note,
      pinned: true,
      localSummary: true,
    });
  };

  while (steps < maxSteps) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, text: finalText, toolResults, toolHistory: toolHistorySoFar() };
    }
    steps += 1;
    streamedThisStep = false;
    await maybeSummarizeOlder();
    const callStartedAt = Date.now();
    let reply;
    const onTextDelta = emitDelta;
    const callOnce = (force = false) => callModel({
      messages: callMessages(force),
      systemPrompt,
      systemPromptCloud,
      tools,
      signal,
      depth,
      maxTokens,
      reasoningEffort,
      onEvent: emit,
      onTextDelta,
    });
    try {
      try {
        reply = await callOnce(false);
      } catch (err) {
        if (!(err?.aborted || err?.name === "AbortError" || signal?.aborted) && !contextRetryUsed && isContextError(err)) {
          contextRetryUsed = true;
          emit({ stage: "Compacted", note: "Context window reached — compacted and retrying once" });
          reply = await callOnce(true);
        } else {
          throw err;
        }
      }
      if (reply?.error && !contextRetryUsed && isContextError(reply)) {
        contextRetryUsed = true;
        emit({ stage: "Compacted", note: "Context window reached — compacted and retrying once" });
        reply = await callOnce(true);
      }
    } catch (err) {
      logModelCall(eventLog, null, { maxTokens, durationMs: Date.now() - callStartedAt, callError: err });
      if (err?.aborted || err?.name === "AbortError" || signal?.aborted) {
        return { ok: false, aborted: true, text: finalText, toolResults, toolHistory: toolHistorySoFar() };
      }
      if (err && typeof err === "object") {
        err.toolResults = toolResults;
        err.toolHistory = toolHistorySoFar();
      }
      throw err;
    }
    logModelCall(eventLog, reply, { maxTokens, durationMs: Date.now() - callStartedAt });

    if (reply?.usage) totalUsage = reply.usage;
    let text = stripSpecialTokens(String(reply?.text || ""));
    let calls = Array.isArray(reply?.toolCalls) ? reply.toolCalls : [];

    if (reply?.error) {
      const looksLikeMalformedTool = /could not execute tool|required field|missing required|invalid tool|tool call.*(?:error|invalid|malformed)/i.test(text);
      if (looksLikeMalformedTool && !malformedToolRetryUsed && !disableTools && steps < maxSteps) {
        malformedToolRetryUsed = true;
        messages.push({
          role: "user",
          content: `[SYSTEM NOTICE] Your previous tool call failed validation: ${text.slice(0, 300)}. Re-issue the tool call with all required fields as a valid JSON object (for edit_file include path, old_string, and new_string).`,
        });
        emit({ stage: "Retry", note: "Malformed tool call — retrying once with schema hint" });
        continue;
      }
      lastError = text;
      finalText = text;
      if (!streamedThisStep) emit({ error: text });
      finished = true;
      break;
    }

    // Safety net: some cloud models print tool calls as raw JSON lines or <tool> blocks
    // instead of native tool_calls. If the provider did not already extract them, parse
    // and run them here so the loop keeps working instead of showing JSON and stalling.
    if (!disableTools && tools.length) {
      const known = new Set(tools.map((t) => t && t.name).filter(Boolean));
      const ex = extractToolCallsFromText(text, known);
      if (ex.toolCalls.length) {
        const seen = new Set(calls.map((tc) => `${tc.name}|${JSON.stringify(tc.args ?? {})}`));
        for (const tc of ex.toolCalls) {
          const sig = `${tc.name}|${JSON.stringify(tc.args ?? {})}`;
          if (seen.has(sig)) continue;
          seen.add(sig);
          calls.push({ id: tc.id || `txt-${calls.length}-${tc.name}`, name: tc.name, args: tc.args ?? {} });
        }
        text = ex.text;
      } else if (ex.text !== text) {
        text = ex.text;
      }
    }
    lastStepHadToolCalls = calls.length > 0;

    if (reply?.stop === "length" || reply?.finishReason === "length") {
      // Continue once only for plain text: partial tool-call JSON must never be executed,
      // and an additional call after side effects could duplicate work.
      if (!lengthContinuationUsed && calls.length === 0 && text.trim() && steps < maxSteps) {
        lengthContinuationUsed = true;
        lengthPrefix = text;
        messages.push({ role: "assistant", content: text, text });
        messages.push({ role: "user", content: "Continue exactly where the previous response was cut off. Do not repeat completed text or claim unfinished work is complete.", text: "Continue exactly where the previous response was cut off. Do not repeat completed text or claim unfinished work is complete." });
        emit({ stage: "Continuing", note: "Output token limit reached; continuing once" });
        continue;
      }
      const notice = "Response cut off at the output token limit (finish_reason=length); no further safe continuation was available.";
      lastError = notice;
      const visible = `[${notice}]`;
      if (!sourceNamed && !hasNamedIslamicSource(text)) {
        finalText = ISLAMIC_BLOCK;
        emit({ token: ISLAMIC_BLOCK, textDelta: ISLAMIC_BLOCK });
        streamedThisStep = true;
        turnEmittedText = true;
      } else {
        finalText = text.trim() ? text + "\n\n" + visible : visible;
        if (streamedThisStep) emit({ token: "\n\n" + visible, textDelta: "\n\n" + visible });
        else emit({ token: finalText, textDelta: finalText });
      }
      emit({ stage: "Truncated", note: notice });
      emit({ error: notice });
      truncated = true;
      finished = true;
      break;
    }

     if (disableTools && calls.length > 0) {
       finalText = text;
       finished = true;
       break;
     }

    if (calls.length === 0) {
      finalText = lengthPrefix ? `${lengthPrefix}${text}` : text;
      finished = true;
      if (!text.trim()) emptyReplies += 1;
      let nudge = verify.checkNudge({ hadToolCallsInTurn: toolResults.length > 0, text, userText });
      if (!nudge.shouldNudge && !bailoutNudgeFired && mode !== "ask" && typeof _checkUnplannedBailout === "function") {
        const corrective = _checkUnplannedBailout(text, { mode, toolResults });
        if (corrective) {
          bailoutNudgeFired = true;
          nudge = { shouldNudge: true, reason: "unplanned_bailout", prompt: corrective };
        }
      }

      // Grounding guard (Hermes/OpenHands-style): if the final answer claims work it never
      // did — wrote/edited a file without calling write_file/edit_file, claimed tests passed
      // without a run_command, claimed a full codebase read with <4 reads, or claimed a
      // web_consult the user explicitly asked for — send ONE corrective nudge and continue.
      if (!groundingSteerUsed && !nudge.shouldNudge && steps < maxSteps && !disableTools && mode !== "ask") {
        // The guard must see the WHOLE turn: edits/tests run on earlier steps still count.
        const stepResults = toolResults;
        const ledger = { writes: 0, commands: 0, receipts: [] };
        for (const t of stepResults) {
          if (!t) continue;
          const ok = t.result && t.result.ok !== false && !t.result.denied;
          if ((t.name === "write_file" || t.name === "edit_file") && ok) ledger.writes += 1;
          if (t.name === "run_command" && !t.result?.denied) ledger.commands += 1;
          ledger.receipts.push({ name: t.name, ok, path: t.args?.path ?? t.args?.file_path ?? null, exitCode: t.result?.exitCode ?? null });
        }
        const fab = checkAntiFabrication(text, ledger, { toolsEnabled: true, mode, userText, toolCallsThisTurn: stepResults.length });
        const truth = checkPostToolTruth(text, { userPrompt: userText, toolResults: stepResults });
        const corrective = (fab && fab.corrective) || (truth && truth.corrective);
        if (corrective) {
          // Hermes-style: remember the mistake as a reusable lesson for future runs.
          try { captureLearning({ projectDir, homeDir, text: lessonForGuard(fab?.guard || truth?.guard || "truth"), tag: "truth" }); } catch { /* ignore */ }
          groundingSteerUsed = true;
          messages.push({ role: "assistant", content: text, text });
          messages.push({ role: "user", content: corrective, text: corrective });
          emit({ stage: "Grounding", note: `Truth guard fired (${fab?.guard || truth?.guard || "unknown"})` });
          finished = false;
          continue;
        }
      }

      if (nudge.shouldNudge && steps < maxSteps) {
        messages.push({ role: "assistant", content: text, text });
        messages.push({ role: "user", content: nudge.prompt, text: nudge.prompt });
        emit({ stage: "Verify", note: `Auto-nudge: ${nudge.reason}` });
        finished = false;
        continue;
      }
      if (!sourceNamed && !hasNamedIslamicSource(text)) {
        // No named source: replace the answer and do not stream it.
        finalText = ISLAMIC_BLOCK;
        if (turnEmittedText && lastTurnChar !== "\n") emit({ token: "\n\n", textDelta: "\n\n" });
        emit({ token: ISLAMIC_BLOCK, textDelta: ISLAMIC_BLOCK });
        turnEmittedText = true;
        lastTurnChar = ISLAMIC_BLOCK.slice(-1);
        break;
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
    turnToolMessages.push({ role: "assistant", text, toolCalls: calls });

    const currentSigs = calls.map((tc) => toolSignature(tc.name, tc.args));
    const hypothetical = loopGuard.callHistory.concat(currentSigs);
    let isCycle = false;
    let cyclePeriod = currentSigs.length;
    for (let period = 2; period <= 4; period += 1) {
      if (hypothetical.length < period * 3) continue;
      let laps = 1;
      while (true) {
        const base = hypothetical.length - period * (laps + 1);
        if (base < 0) break;
        let equal = true;
        for (let i = 0; i < period; i += 1) {
          if (hypothetical[base + i] !== hypothetical[hypothetical.length - period + i]) { equal = false; break; }
        }
        if (!equal) break;
        laps += 1;
      }
      if (laps >= 3) { isCycle = true; cyclePeriod = period; break; }
    }
    loopGuard.cycleSteer = isCycle;
    loopGuard.cyclePeriod = cyclePeriod;

    const allReadOnly = calls.length > 1 && calls.every((tc) => PARALLEL_READ_TOOLS.has(tc.name));
    if (allReadOnly) {
      // Execute all read-only I/O concurrently, then apply loop-guard/verify/results in call order.
      const preflight = await Promise.all(
        calls.map(async (tc) => {
          const sig = toolSignature(tc.name, tc.args);
          const countsSource = loopGuard ? loopGuard.exactCounts : breaker;
          if ((loopGuard && loopGuard.cycleSteer) || (countsSource.get(sig) || 0) >= 2) {
            return { tc, skipped: true, res: null, durationMs: 0 };
          }
          const startedAt = Date.now();
          emit({ tool: { id: tc.id, name: tc.name, args: tc.args, state: "running" } });
          let res;
          try {
            res = await gateway.execute(tc.name, tc.args, { signal });
          } catch (err) {
            res = { ok: false, error: `Tool '${tc.name}' threw: ${err?.message || String(err)}` };
          }
          if (!res || typeof res !== "object") res = { ok: false, error: `Tool '${tc.name}' returned no result` };
          return { tc, skipped: false, res, durationMs: Date.now() - startedAt };
        })
      );
      for (const item of preflight) {
        const { tc, skipped, res } = item;
        const execGateway = skipped ? gateway : { execute: async () => res };
        const toolMsg = await runSingleTool(tc, execGateway, verify, toolResults, emit, breaker, readCounts, loopGuard, signal);
        messages.push(toolMsg);
        turnToolMessages.push({ role: "tool", name: toolMsg.name, toolCallId: toolMsg.toolCallId, content: toolMsg.content });
      }
    } else {
      for (const tc of calls) {
        if (signal?.aborted) {
          return { ok: false, aborted: true, text: finalText, toolResults, toolHistory: toolHistorySoFar() };
        }
        const toolMsg = await runSingleTool(tc, gateway, verify, toolResults, emit, breaker, readCounts, loopGuard, signal);
        messages.push(toolMsg);
        turnToolMessages.push({ role: "tool", name: toolMsg.name, toolCallId: toolMsg.toolCallId, content: toolMsg.content });
      }
    }

    loopGuard.callHistory.push(...currentSigs);
    if (loopGuard.callHistory.length > 64) loopGuard.callHistory.splice(0, loopGuard.callHistory.length - 64);
    loopGuard.cycleSteer = false;

    // Append a one-shot wrap-up notice to the newest tool result when few steps remain.
    if (!stepWarned && steps >= maxSteps - STEP_WARNING_MARGIN && steps < maxSteps) {
      const notice = STEP_WARNING_NOTICE(steps, maxSteps);
      const lastMsg = messages[messages.length - 1];
      if (lastMsg && lastMsg.role === "tool" && typeof lastMsg.content === "string") {
        lastMsg.content = `${lastMsg.content}\n\n${notice}`;
      }
      stepWarned = true;
      emit({ stage: "Step budget", note: notice, steps, maxSteps });
    }
  }

  const stopped = !finished && steps >= maxSteps;
  if (stopped) {
    emit({ stage: "Step limit", note: "Reached step limit — asking for a final answer", steps, maxSteps });
    const limitPrompt = STEP_LIMIT_PROMPT(maxSteps);
    messages.push({ role: "user", content: limitPrompt, text: limitPrompt });
    streamedThisStep = false;
    const callStartedAt = Date.now();
    let summaryReply = null;
    try {
      summaryReply = await callModel({
        messages: compactMessagesForBudget(messages, {
          contextTokens: effectiveContextTokens,
          maxTokens,
          systemPrompt,
          tools: [],
        }),
        systemPrompt,
        systemPromptCloud,
        tools: [],
        signal,
        depth,
        maxTokens,
        reasoningEffort,
        onEvent: emit,
        onTextDelta: emitDelta,
      });
      logModelCall(eventLog, summaryReply, { maxTokens, durationMs: Date.now() - callStartedAt });
    } catch (err) {
      logModelCall(eventLog, null, { maxTokens, durationMs: Date.now() - callStartedAt, callError: err });
      if (err?.aborted || err?.name === "AbortError" || signal?.aborted) {
        return { ok: false, aborted: true, text: finalText, toolResults, toolHistory: toolHistorySoFar() };
      }
      summaryReply = { error: String(err?.message || err) };
    }
    if (signal?.aborted) {
      return { ok: false, aborted: true, text: finalText, toolResults, toolHistory: toolHistorySoFar() };
    }
    const summaryText = summaryReply && !summaryReply.error ? String(summaryReply.text || "").trim() : "";
    let shown;
    if (summaryText) {
      shown = requiresNamedSource && !hasNamedIslamicSource(summaryText) ? ISLAMIC_BLOCK : summaryText;
      if (!streamedThisStep) {
        if (turnEmittedText && lastTurnChar !== "\n") {
          emit({ token: "\n\n", textDelta: "\n\n" });
        }
        emit({ token: shown, textDelta: shown });
        turnEmittedText = true;
      }
    } else {
      shown = STEP_LIMIT_FALLBACK(maxSteps);
      const prefix = turnEmittedText && lastTurnChar !== "\n" ? "\n\n" : "";
      emit({ token: `${prefix}${shown}`, textDelta: `${prefix}${shown}` });
    }
    finalText = finalText.trim() ? `${finalText}\n\n${shown}` : shown;
  }

  return {
    ok: !lastError,
    text: finalText,
    error: lastError || undefined,
    toolResults,
    toolHistory: toolHistorySoFar(),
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
  STEP_WARNING_MARGIN,
  STEP_WARNING_NOTICE,
  STEP_LIMIT_PROMPT,
  STEP_LIMIT_FALLBACK,
  KEEP_RECENT_TOOLS,
  KEEP_MIN_CHARS,
};
