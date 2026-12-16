"use strict";

const { createToolGateway } = require("./tool-gateway.cjs");
const { runCoreLoop } = require("./core-loop.cjs");

const MAX_WORKERS = 4;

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
  onEvent = () => {},
  signal,
  depth = 0,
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
      if (typeof t === "string") return { title: `worker-${i + 1}`, prompt: t.trim() };
      if (t && typeof t === "object") {
        const prompt = String(t.prompt || t.task || t.goal || t.instructions || "").trim();
        if (!prompt) return null;
        return { title: String(t.title || t.name || `worker-${i + 1}`), prompt };
      }
      return null;
    })
    .filter(Boolean);

  if (validTasks.length === 0) {
    return { ok: false, error: "No valid sub-agent tasks provided" };
  }

  const capped = validTasks.length > MAX_WORKERS;
  const toRun = validTasks.slice(0, MAX_WORKERS);
  const results = [];

  for (const item of toRun) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, results };
    }
    const childGateway = createToolGateway({
      projectDir,
      mode,
      alwaysAllowed,
      fullAccess,
      onAsk,
      onRepoMapRefresh,
    });

    const res = await runCoreLoop({
      userText: item.prompt,
      history: [],
      mode,
      projectDir,
      fullAccess,
      modelLabel: item.title,
      gateway: childGateway,
      callModel,
      onEvent,
      signal,
      depth: depth + 1,
    });

    results.push({
      title: item.title,
      ok: res.ok !== false,
      text: res.text || "",
      toolResults: res.toolResults || [],
    });
  }

  return {
    ok: results.every((r) => r.ok),
    results,
    capped,
    totalRequested: validTasks.length,
    executed: toRun.length,
    note: capped ? `Capped at ${MAX_WORKERS} workers (requested ${validTasks.length}).` : undefined,
  };
}

module.exports = { runSubagents, MAX_WORKERS };
