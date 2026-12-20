"use strict";

/**
 * Two-model orchestration for KetCode (Engine v2).
 *
 * Design (grounded in OpenCode's model-agnostic loop + tiered routing):
 *   - The CLOUD model is ALWAYS ON and acts as the Planner + Router + fallback Executor.
 *   - The LOCAL model (Qwen4-35b) is the Coder / Executor for implementation work.
 *   - Flow: task -> cloud plans -> cloud splits into subtasks, assigning each to
 *     LOCAL (write/edit/run/build/test) or CLOUD (research/analysis/web/summarise) ->
 *     half run on local Qwen4, half run on cloud itself. If the local model stalls or
 *     exceeds its time budget, the cloud TAKES OVER that subtask and finishes it.
 *
 * This module is dependency-light on purpose: it only requires ./tiers.cjs for the
 * planner caller + first-reply timeout. Every loop/tool/fallback decision is delegated
 * back to the caller via `runLoop` so the host keeps its gateway, approvals, critic
 * and event log intact.
 */

const { runPlanner, firstReplyTimeout, loadRepoMap } = require("./tiers.cjs");

/** Append-only "is this result empty / failed" test, mirrors index.cjs. */
function emptyResult(r) {
  return (
    !r ||
    r.ok === false ||
    Boolean(r.error) ||
    (!String(r.text || "").trim() && !(Array.isArray(r.toolResults) && r.toolResults.length > 0))
  );
}

/**
 * Ask the cloud Planner to split a plan into subtasks, each tagged for LOCAL or CLOUD.
 * Best-effort: any line we cannot parse becomes a LOCAL subtask, and a fully
 * unparseable answer degrades to a single LOCAL subtask (cloud still rescues it).
 */
async function decomposePlan({ plannerCall, goal = "", planText = "", signal, maxSubtasks = 8 } = {}) {
  const safeGoal = String(goal || "").slice(0, 4000);
  const safePlan = String(planText || "").slice(0, 4000);
  const prompt =
    "You are routing a coding task to a two-model team.\n" +
    "LOCAL = Qwen4-35b on this PC: best at writing/editing code, running builds, tests and commands, and implementation.\n" +
    "CLOUD = a small always-on model: best at web research, reading docs, analysis and summarising.\n\n" +
    "Split the plan below into independent subtasks. Assign each subtask to LOCAL or CLOUD.\n" +
    `Aim for roughly half LOCAL and half CLOUD. Use at most ${maxSubtasks} subtasks.\n` +
    "Reply with NOTHING but numbered lines in this exact shape:\n" +
    "1. <short title> [local]\n" +
    "2. <short title> [cloud]\n\n" +
    `GOAL:\n${safeGoal}\n\nPLAN:\n${safePlan}\n`;

  let raw = "";
  if (typeof plannerCall === "function") {
    try {
      const res = await plannerCall({
        messages: [{ role: "user", text: prompt }],
        systemPrompt:
          "You are a terse routing assistant. Output only the numbered subtask list requested. No prose.",
        maxTokens: 700,
        signal,
        onEvent: () => {},
      });
      raw = String(res?.text || "").trim();
    } catch {
      raw = "";
    }
  }

  const lines = raw.split("\n");
  const subtasks = [];
  const re = /^\s*(?:\d+)[.)]\s+(.+?)\s*\[(local|cloud)\]\s*$/i;
  for (const line of lines) {
    const m = re.exec(line);
    if (!m) continue;
    const title = String(m[1]).trim().replace(/\s*\[(?:local|cloud)\]\s*$/i, "").trim();
    const exec = m[2].toLowerCase() === "cloud" ? "cloud" : "local";
    if (title) subtasks.push({ title, exec });
  }

  if (!subtasks.length) {
    // Could not parse the split: let the local model do the whole task (cloud rescues on stall).
    return [{ title: safeGoal || "Complete the task", exec: "local" }];
  }
  return subtasks.slice(0, maxSubtasks);
}

/**
 * Run a task across the two models per the user's spec.
 *
 * @param {object} o
 * @param {string} o.goal               The user's task.
 * @param {function} o.runLoop          (callFn, {contextTokensIn, historyOverride, userTextOverride}) => runCoreLoop result.
 * @param {function} o.localLoopCall    Serialised local (Qwen4) caller.
 * @param {function} o.cloudCall        Cloud executor caller (coder/chat role).
 * @param {function} o.plannerCall      Cloud planner caller.
 * @param {number} o.localContextBudget Context tokens for local subtasks.
 * @param {number} o.promptContextTokens Context tokens for cloud subtasks.
 * @param {function} o.emit             Event emitter.
 * @param {object}  o.signal            Abort signal.
 * @param {string}  o.projectDir
 * @param {string}  o.mode
 * @param {object}  o.settings          Ket settings (for budgets / disable flag).
 * @returns {Promise<object>} tier1-compatible result.
 */
async function runTwoModelTurn(o = {}) {
  const {
    goal = "",
    runLoop,
    localLoopCall,
    cloudCall,
    plannerCall,
    localContextBudget,
    promptContextTokens,
    emit = () => {},
    signal,
    projectDir = "",
    mode = "auto",
    settings = {},
  } = o;

  const localBudgetMs = Math.max(20000, Number(settings?.pipeline?.localBudgetMs) || 180000);
  const cloudBudgetMs = Math.max(20000, Number(settings?.pipeline?.cloudBudgetMs) || 90000);

  // 1) Plan (cloud is always-on planner).
  emit({ stage: "Planning", note: "Cloud planner is writing the plan" });
  let planText = "";
  try {
    const planned = await runPlanner({
      userText: goal,
      projectDir,
      mode,
      repoMap: loadRepoMap(projectDir),
      plannerCall: plannerCall ? firstReplyTimeout(plannerCall, 45000) : null,
      signal,
    });
    if (planned?.ok && planned.plan) planText = planned.plan;
  } catch {
    /* fall through with no plan */
  }
  if (!planText) planText = `Goal: ${goal}`;

  // 2) Split into subtasks (cloud routes half to local, half to itself).
  emit({ stage: "Splitting", note: "Cloud is splitting the work between local Qwen4 and itself" });
  const subtasks = await decomposePlan({ plannerCall, goal, planText, signal });

  // 3) Execute each subtask, local-first, with cloud takeover on stall.
  const planMsg = { role: "system", content: `[Plan to follow]\n${planText}`, text: `[Plan to follow]\n${planText}` };
  let cumulative = Array.isArray(o.history) ? [...o.history, planMsg] : [planMsg];

  let fullText = "";
  const allToolResults = [];
  let lastToolHistory = [];
  let anyVerified = false;

  for (let i = 0; i < subtasks.length; i += 1) {
    const st = subtasks[i];
    const isLocal = st.exec === "local";
    const budgetMs = isLocal ? localBudgetMs : cloudBudgetMs;
    const baseCaller = isLocal ? localLoopCall : cloudCall;
    const caller = firstReplyTimeout(baseCaller, budgetMs);
    const userText =
      `${goal}\n\n[Plan]\n${planText}\n\n` +
      `Execute ONLY subtask ${i + 1} of ${subtasks.length}: ${st.title}.\n` +
      `Use the tools you need. When done, report exactly what you changed and the verification result.`;

    const runOpts = {
      contextTokensIn: isLocal ? localContextBudget : promptContextTokens,
      historyOverride: cumulative,
      userTextOverride: userText,
    };

    emit({
      tier: isLocal ? "local" : "cloud",
      stage: `Subtask ${i + 1}/${subtasks.length}: ${st.title} (${isLocal ? "Qwen4" : "cloud"})`,
    });

    let sub = null;
    let usedCloudFallback = false;
    try {
      sub = await runLoop(caller, runOpts);
    } catch (err) {
      if (err?.aborted || signal?.aborted) throw err;
      // Local stalled / errored past its budget: cloud takes over this subtask.
      if (isLocal && typeof cloudCall === "function") {
        usedCloudFallback = true;
        emit({
          tier: "cloud",
          fallbackFrom: "local",
          stage: `Local Qwen4 too slow/errored (${String(err?.message || "stall").slice(0, 120)}); cloud is taking over subtask ${i + 1}`,
        });
        sub = await runLoop(firstReplyTimeout(cloudCall, cloudBudgetMs), {
          ...runOpts,
          userTextOverride:
            userText + "\n\n[Note: the local model stalled or failed; please complete this subtask now.]",
        });
      } else {
        sub = { ok: false, text: "", toolResults: [], toolHistory: [], error: String(err?.message || err) };
      }
    }

    // Quiet takeover: local returned nothing/empty -> cloud finishes the subtask.
    if (!usedCloudFallback && isLocal && emptyResult(sub) && typeof cloudCall === "function") {
      usedCloudFallback = true;
      emit({
        tier: "cloud",
        fallbackFrom: "local",
        stage: `Local Qwen4 returned nothing for subtask ${i + 1}; cloud is taking over`,
      });
      sub = await runLoop(firstReplyTimeout(cloudCall, cloudBudgetMs), {
        ...runOpts,
        userTextOverride:
          userText + "\n\n[Note: the local model produced no output; please complete this subtask now.]",
      });
    }

    if (sub && Array.isArray(sub.toolResults)) allToolResults.push(...sub.toolResults);
    if (sub && Array.isArray(sub.toolHistory) && sub.toolHistory.length) {
      cumulative = [...cumulative, ...sub.toolHistory];
      lastToolHistory = sub.toolHistory;
    }
    if (sub?.isVerified) anyVerified = true;
    const t = (sub?.text || "").trim();
    if (t) fullText += (fullText ? "\n\n" : "") + `**${st.title}**\n${t}`;
  }

  if (signal?.aborted) {
    return { ok: false, aborted: true, text: fullText, toolResults: allToolResults, toolHistory: lastToolHistory, isVerified: anyVerified };
  }

  return {
    ok: true,
    aborted: false,
    text: fullText.trim(),
    toolResults: allToolResults,
    toolHistory: lastToolHistory,
    isVerified: anyVerified,
    error: null,
  };
}

module.exports = { runTwoModelTurn, decomposePlan, emptyResult };
