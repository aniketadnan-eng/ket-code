"use strict";

const { createToolGateway } = require("./tool-gateway.cjs");
const { runCoreLoop } = require("./core-loop.cjs");
const { classifyIntent } = require("./router.cjs");
const { reviewEdits } = require("./critic.cjs");
const { consultFrontier } = require("./frontier.cjs");
const { runSubagents } = require("./subagent.cjs");

/**
 * KetCode Engine v2 — 3-Tier Closed-Loop Orchestrator
 *
 * Tier 0 (router.cjs): Local Qwen intent gate (chat / clarify / task)
 * Tier 1 (core-loop.cjs): Free Cloud streaming tool loop (10-step cap)
 * Tier 0 (critic.cjs): Diff + syntax critic
 * Tier 2 (frontier.cjs): Max 1 surgical rescue pass on cap/failure/critic-reject
 */
async function runTurn(opts = {}) {
  const userText = String(opts.userText ?? opts.prompt ?? opts.message ?? opts.userMessage ?? "");
  const {
    history = [],
    mode = "ask",
    entries = [],
    settings,
    ctx = {},
    onEvent,
    signal,
    callModel,
    callLocal = null,
    askWeb = null,
  } = opts;

  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const modelLabel = entries?.[0]?.model || "default";

  if (signal?.aborted) {
    return { ok: false, aborted: true, text: "", toolResults: [] };
  }

  // Tier 0: Intent Gate
  const route = await classifyIntent({ userText, hasHistory: history.length > 0, callLocal, onEvent: emit });
  if (route.intent === "clarify" || (route.intent === "chat" && route.reply)) {
    emit({ token: route.reply });
    emit({ done: true });
    return { ok: true, text: route.reply, toolResults: [], stopped: false, intent: route.intent };
  }

  const s = typeof settings?.get === "function" ? settings.get() : settings || {};
  const projectDir = s?.projects?.current || ctx?.projectDir || process.cwd();
  const fullAccess = Boolean(s?.fullAccess);
  const alwaysAllowed = s?.alwaysAllowed || [];

  if (typeof callModel !== "function") {
    emit({ tier: { id: "cloud", label: "Free Cloud", model: modelLabel } });
    return { ok: true, text: "", toolResults: [], stopped: false };
  }

  const customHandlers = {
    web_consult: (args) =>
      consultFrontier({ args, projectDir, fullAccess, askWeb: askWeb || ctx?.askWeb, onEvent: emit }),
    spawn_subagent: (args) =>
      runSubagents({
        args,
        projectDir,
        mode,
        alwaysAllowed,
        fullAccess,
        onAsk: ctx?.onAsk || null,
        onRepoMapRefresh: ctx?.onRepoMapRefresh || null,
        callModel,
        onEvent: emit,
        signal,
        depth: 0,
      }),
    spawn_subagents: (args) =>
      runSubagents({
        args,
        projectDir,
        mode,
        alwaysAllowed,
        fullAccess,
        onAsk: ctx?.onAsk || null,
        onRepoMapRefresh: ctx?.onRepoMapRefresh || null,
        callModel,
        onEvent: emit,
        signal,
        depth: 0,
      }),
  };

  // Approval bridge: use ctx.onAsk when provided, else main.cjs's requestApproval card.
  const onAsk =
    typeof ctx?.onAsk === "function"
      ? ctx.onAsk
      : typeof ctx?.requestApproval === "function"
        ? (req) => ctx.requestApproval({ name: req.toolName, args: req.args, tool: req.toolName, signal })
        : null;

  const gateway = createToolGateway({
    projectDir,
    mode,
    alwaysAllowed,
    fullAccess,
    onAsk,
    onBeforeEdit: typeof opts.onBeforeEdit === "function" ? opts.onBeforeEdit : null,
    onRepoMapRefresh: ctx?.onRepoMapRefresh || null,
    customHandlers,
  });

  // Tier 1: Free Cloud Core Loop
  let tier1 = await runCoreLoop({
    userText,
    history,
    mode,
    projectDir,
    fullAccess,
    modelLabel,
    tierId: "cloud",
    tierLabel: "Free Cloud",
    gateway,
    callModel,
    onEvent: emit,
    signal,
  });

  if (tier1.aborted) return tier1;

  // Tier 0: Diff Critic
  const editedFiles = Array.from(
    new Set(
      (tier1.toolResults || [])
        .filter((t) => (t.name === "edit_file" || t.name === "write_file") && t.result?.ok)
        .map((t) => String(t.args?.path || ""))
        .filter(Boolean)
    )
  );

  let criticRes = { ok: true, issues: [], diff: "" };
  if (editedFiles.length > 0) {
    criticRes = await reviewEdits({
      userText,
      projectDir,
      editedFiles,
      isVerified: Boolean(tier1.isVerified),
      callLocal,
    });
    const cpId =
      opts.checkpointId ||
      (typeof gateway.getCheckpointId === "function" ? gateway.getCheckpointId() : null) ||
      (typeof opts.getCheckpointId === "function" ? opts.getCheckpointId() : null) ||
      null;
    emit({
      diff: {
        files: editedFiles,
        patch: criticRes.diff || "",
        checkpointId: cpId,
      },
    });
  }

  const verifyFails = (tier1.toolResults || []).filter(
    (t) => t.name === "run_command" && t.result?.ok === false
  ).length;

  const needsRescue =
    (tier1.stopped || verifyFails >= 2 || !criticRes.ok) && typeof (askWeb || ctx?.askWeb) === "function";

  // Tier 2: Frontier Web AI Surgical Rescue (max 1 pass per turn)
  if (needsRescue) {
    const errorTrace = criticRes.issues.join("\n") || (tier1.stopped ? "Hit 10-step cap without finishing." : "Verification failed.");
    const frontierRes = await consultFrontier({
      args: {
        question: `Surgical rescue needed for goal: ${userText}\nProvide exact minimal fix.`,
        files: editedFiles,
        error_trace: errorTrace,
      },
      projectDir,
      fullAccess,
      askWeb: askWeb || ctx?.askWeb,
      onEvent: emit,
    });

    if (frontierRes.ok && frontierRes.answer) {
      const rescueTurn = await runCoreLoop({
        userText: `Apply this surgical fix from Frontier Web AI and re-verify:\n${frontierRes.answer}`,
        history: [],
        mode,
        projectDir,
        fullAccess,
        modelLabel,
        tierId: "cloud",
        tierLabel: "Free Cloud",
        gateway,
        callModel,
        onEvent: emit,
        signal,
      });
      tier1 = {
        ...rescueTurn,
        toolResults: [...(tier1.toolResults || []), ...(rescueTurn.toolResults || [])],
        escalated: true,
      };
    }
  }

  emit({ done: true });
  return tier1;
}

module.exports = { runTurn };
