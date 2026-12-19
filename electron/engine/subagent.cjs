"use strict";

const { createToolGateway } = require("./tool-gateway.cjs");
const { runCoreLoop, MAX_STEPS } = require("./core-loop.cjs");
const { CHILD_EXCLUDED_TOOLS } = require("./tools.cjs");

const MAX_WORKERS = 4;
const MAX_REPORT_CHARS = 6000;

/** Keep only the useful facts from a worker's tool calls (no file bodies, no stdout dumps). */
function compactToolReceipt(list) {
  const arr = Array.isArray(list) ? list : [];
  return arr.slice(0, 40).map((t) => {
    const name = String(t?.name || "tool");
    const r = t?.result && typeof t.result === "object" ? t.result : {};
    const args = t?.args && typeof t.args === "object" ? t.args : {};
    const out = { name, ok: r.ok !== false };
    const target = args.path ?? args.file ?? args.query ?? args.command ?? args.url ?? "";
    if (target) out.target = String(target).slice(0, 200);
    if (r.ok === false && r.error) out.error = String(r.error).slice(0, 200);
    if (r.truncated) out.truncated = true;
    return out;
  });
}

/** Worker tier: 'coder' (default, reads/writes) or 'planner' (planning only). 'local' runs on the local core model. */
function normalizeWorkerTier(v) {
  const t = String(v || "").trim().toLowerCase();
  if (t === "planner" || t === "plan") return "planner";
  if (t === "local" || t === "local-core" || t === "core") return "local";
  return "coder";
}

/**
 * Unified child-loop sub-agents for Engine v2.
 * Supports `spawn_subagent` (single task) and `spawn_subagents` (list of tasks).
 * - Runs child `core-loop.cjs` with `depth = 1` (no nested spawning).
 * - Executes all valid tasks up to MAX_WORKERS instead of silently dropping extras (B7).
 * - Inherits write permissions cleanly through `policy.cjs` / `onAsk` (B8).
 */
async function runSubagents({
  args = {},
  projectDir,
  mode = "ask",
  alwaysAllowed = [],
  fullAccess = false,
  onAsk = null,
  onRepoMapRefresh = null,
  callModel,
  // Optional per-tier router: callFor('coder'|'planner'|'local') -> callModel-like fn or null.
  callFor = null,
  // Plugin / Claude-style agent roles: [{ name, description, body }]. A task with agent:<name> gets that role prompt.
  pluginAgents = [],
  // Same instruction sources and tools as the parent turn, so a worker reaches the
  // project instructions, skills, profile, custom tools (memory/MCP) and hooks.
  skillsCatalog = "",
  profileBlock = "",
  homeDir,
  customHandlers = {},
  extraTools = [],
  preToolHook = null,
  postToolHook = null,
  onEvent = () => {},
  signal,
  depth = 0,
  // Respect pipeline.subagents.max from settings (default = MAX_WORKERS).
  maxWorkers = MAX_WORKERS,
  // Long tasks: give a worker the same step budget as the parent turn (default MAX_STEPS).
  maxSteps = MAX_STEPS,
  // False when the user said "use coder" — no local Qwen fallback or summarizer in workers.
  allowLocal = true,
  summarizeOlder = null,
}) {
  if (depth >= 1) {
    return { ok: false, error: "Nested sub-agent spawning is disabled (depth >= 1)" };
  }

  let tasks = [];
  if (Array.isArray(args.agents) && args.agents.length > 0) {
    tasks = args.agents;
  } else if (Array.isArray(args.tasks) && args.tasks.length > 0) {
    tasks = args.tasks;
  } else if (args.prompt || args.task || args.goal) {
    tasks = [{ title: args.title || "worker-1", prompt: args.prompt || args.task || args.goal }];
  }

  const validTasks = tasks
    .map((t, i) => {
      if (typeof t === "string") return { title: `worker-${i + 1}`, prompt: t.trim(), tier: "coder" };
      if (t && typeof t === "object") {
        const prompt = String(t.prompt || t.task || t.goal || t.instructions || "").trim();
        if (!prompt) return null;
        return {
          title: String(t.title || t.name || `worker-${i + 1}`),
          prompt,
          tier: normalizeWorkerTier(t.tier || t.route || t.model_role),
          agent: String(t.agent || t.subagent || "").trim(),
        };
      }
      return null;
    })
    .filter(Boolean);

  if (validTasks.length === 0) {
    return { ok: false, error: "No valid sub-agent tasks provided" };
  }

  const cap = Math.max(1, Math.min(MAX_WORKERS, Math.floor(Number(maxWorkers)) || MAX_WORKERS));
  const capped = validTasks.length > cap;
  const toRun = validTasks.slice(0, cap);

  const runWorker = async (item, idx) => {
    const tier = normalizeWorkerTier(item.tier);
    const primary = typeof callFor === "function" ? callFor(tier) || callModel : callModel;
    // A named plugin agent role prepends its Markdown body to the child system prompt.
    const wantAgent = String(item.agent || "").toLowerCase();
    const agentDef = wantAgent
      ? (Array.isArray(pluginAgents) ? pluginAgents : []).find((a) => a && String(a.name || "").toLowerCase() === wantAgent)
      : null;
    const helperGoal = `You are Cloud Coder, the full coder and main worker. You do the whole task yourself with tools: read, edit, run commands, and verify.\nPlanner and Local Qwen are helpers and buffers only. Local Qwen reads images, summarizes, and keeps personal profile/memory (never code) — it is not a second coder. Never wait for a helper or hand off your work.\nFollow the goal step by step until the task is complete and checked. Do not stop early, do not stop at a plan, and never reply "Stopped.".\nCall tools through the tool interface only. Never print a tool call as JSON text (like {"name":"read_file","arguments":{}}) or output chat-template tokens in your reply.\nDo not just list files. Read them and reason about them.\nIf context gets too long, older tool output can be summarized by the local model; use summarize_context when needed.`;
    const systemPromptExtra = [helperGoal, agentDef
      ? `--- Agent role: ${agentDef.name} ---\n${String(agentDef.body || "").slice(0, 4000)}`
      : ""].filter(Boolean).join("\n\n");
    // Cloud worker failed -> the local core model takes over (calls are serialised by the caller).
    // Disabled when the user said "use coder".
    const localFallback = allowLocal && typeof callFor === "function" && tier !== "local" ? callFor("local") : null;
    const childHandlers = {};
    for (const [name, fn] of Object.entries(customHandlers || {})) {
      if (typeof fn === "function" && !CHILD_EXCLUDED_TOOLS.has(name)) childHandlers[name] = fn;
    }
    // Extra host tools (for example MCP) carry their own handler; register it in the child too.
    for (const t of Array.isArray(extraTools) ? extraTools : []) {
      if (t && t.name && typeof t.handler === "function" && !CHILD_EXCLUDED_TOOLS.has(t.name)) childHandlers[t.name] = t.handler;
    }
    const childGateway = createToolGateway({
      projectDir,
      mode,
      alwaysAllowed,
      fullAccess,
      onAsk,
      onRepoMapRefresh,
      customHandlers: childHandlers,
      preToolHook,
      postToolHook,
    });
    const runOnce = (callFn) =>
      runCoreLoop({
        userText: item.prompt,
        history: [],
        mode,
        projectDir,
        fullAccess,
        modelLabel: item.title,
        gateway: childGateway,
        callModel: callFn,
        onEvent,
        signal,
        depth: depth + 1,
        maxSteps,
        summarizeOlder: allowLocal ? summarizeOlder : null,
        systemPromptExtra,
        skillsCatalog,
        profileBlock,
        extraTools,
        ...(homeDir ? { homeDir } : {}),
      });
    const noteFallback = () => {
      try {
        onEvent({ helper: { id: `h${idx + 1}`, role: tier, task: item.title, state: "running", note: "cloud worker failed — local core takes over" } });
      } catch {
        /* UI only */
      }
    };
    let res;
    try {
      res = await runOnce(primary);
      const empty = !String(res?.text || "").trim() && !(Array.isArray(res?.toolResults) && res.toolResults.length > 0);
      if (!signal?.aborted && res && (res.ok === false || res.error || empty) && localFallback && localFallback !== primary) {
        noteFallback();
        res = await runOnce(localFallback);
      }
    } catch (err) {
      if (err?.aborted || signal?.aborted) throw err;
      if (localFallback && localFallback !== primary) {
        noteFallback();
        res = await runOnce(localFallback);
      } else {
        throw err;
      }
    }
    // Verification step: ask the planner to check the helper's work.
    let verifiedReport = String(res?.text || "");
    const plannerFn = typeof callFor === "function" ? callFor("planner") : null;
    if (plannerFn && verifiedReport.trim() && !signal?.aborted) {
      try {
        const verifyRes = await plannerFn({
          messages: [{ role: "user", content: `A helper did this task: ${item.prompt}\n\nHelper's report:\n${verifiedReport.slice(0, 4000)}\n\nIs this correct and complete? Reply with YES or NO and a short reason.` }],
          systemPrompt: "You are a verifier. Check if the helper's work is correct and complete.",
          maxTokens: 200,
        });
        const verifyText = String(verifyRes?.text || verifyRes?.content || "").trim();
        if (verifyText) {
          verifiedReport = `${verifiedReport}\n\n[Verification: ${verifyText.slice(0, 300)}]`;
        }
      } catch {
        // Verification failed; keep the original report.
      }
    }
    const report = verifiedReport;
    const files = Array.from(
      new Set(
        (Array.isArray(res?.toolResults) ? res.toolResults : [])
          .filter((t) => (t?.name === "edit_file" || t?.name === "write_file") && t?.result?.ok)
          .map((t) => String(t?.args?.path || ""))
          .filter(Boolean)
      )
    );
    return {
      title: item.title,
      tier,
      ok: res?.ok !== false,
      text: report.length > MAX_REPORT_CHARS ? `${report.slice(0, MAX_REPORT_CHARS)}\n…[report truncated]` : report,
      // Compact receipt for the parent: never echo full file contents back. That once
      // made one spawn_subagents tool result 709 KB in the saved chat and next prompt.
      toolResults: compactToolReceipt(res?.toolResults),
      ...(files.length ? { files } : {}),
    };
  };

  // Cloud workers run in parallel. Local fallbacks are serialised by the tier router,
  // so one local slot is never hit twice at once.
  const settled = await Promise.allSettled(toRun.map((item, i) => runWorker(item, i)));
  const results = settled.map((r, i) =>
    r.status === "fulfilled"
      ? r.value
      : {
          title: toRun[i].title,
          tier: normalizeWorkerTier(toRun[i].tier),
          ok: false,
          text: "",
          toolResults: [],
          error: String(r.reason?.message ?? r.reason ?? "worker failed"),
        }
  );

  if (signal?.aborted) return { ok: false, aborted: true, results };
  return {
    ok: results.every((r) => r.ok),
    results,
    capped,
    totalRequested: validTasks.length,
    executed: toRun.length,
    note: capped ? `Capped at ${cap} worker${cap === 1 ? "" : "s"} (requested ${validTasks.length}).` : undefined,
  };
}

module.exports = { runSubagents, MAX_WORKERS };
