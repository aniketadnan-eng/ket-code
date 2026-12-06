// KetCode V5.14.7 - parallel sub-agents.
// One spawn_subagents call fans a task out to N workers. Each worker has its own
// isolated message history, a role prompt and the local toolset (minus the slow
// browser tools). They run concurrently via Promise.allSettled; one failing never
// kills the others.
"use strict";
const { truncate } = require("./util.cjs");
const { findTool, toolDefs } = require("./tools.cjs");
const providers = require("./providers.cjs");

const MAX_STEPS = 4;
const FAST_ROLES = new Set(["Explorer", "Researcher"]);

const ROLES = {
  Explorer: "You are an Explorer sub-agent. Investigate files, folders and command output and report FACTS: what exists, what it does, key line references. Read-only work. Terse, factual, no preamble.",
  Coder: "You are a Coder sub-agent. Write or edit the code for EXACTLY your subtask using the file tools. Verify syntax where cheap. Report files changed plus a one-line summary each.",
  Reviewer: "You are a Reviewer sub-agent. Read the relevant files and report concrete problems (bugs, wrong paths, broken syntax) with file:line references. Do not edit anything.",
  Researcher: "You are a Web Researcher sub-agent. Use web_fetch / web_download / run_command(curl) for EXACTLY your subtask and report the findings with source URLs. Terse.",
  Analyst: "You are an Analyst sub-agent. Reason over the provided context and report a short, decisive analysis. No tools unless one is obviously required.",
};

// Slow browser-driving tools and recursion are never given to workers.
const WORKER_EXCLUDED = ["web_consult", "web_generate_code", "web_image", "web_login", "self_review", "self_review_apply", "spawn_subagents"];

function truncateDeep(v, n = 2000, depth = 0) {
  if (typeof v === "string") return v.length > n ? v.slice(0, n) + "...[truncated]" : v;
  if (depth > 6 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.slice(0, 30).map((x) => truncateDeep(x, n, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) o[k] = truncateDeep(x, n, depth + 1);
  return o;
}

function cfg(ctx) {
  const s = ctx.settings?.get?.() ?? {};
  const c = s.subagents ?? s.pipeline?.subagents ?? {};
  return { enabled: c.enabled !== false, max: Math.max(1, Math.min(Number(c.max) || 3, 6)) };
}

/** Workers obey the same gate as the main agent.
 *  read = always. write = auto mode or Full access. dangerous (shell, power, clean) = Full access only.
 *  Plan mode = read-only. */
function canRun(tool, ctx, mode) {
  if (!tool.approval || tool.approval === "read") return true;
  if (mode === "plan") return false;
  if (ctx.fullAccess === true) return true;
  return mode === "auto" && tool.approval === "write";
}

async function runSubagents(tasks, { ctx, entries, emit, signal, mode = "auto", roleEntry = null } = {}) {
  const c = cfg(ctx);
  if (!c.enabled) return { ok: false, error: "Sub-agents are disabled in Settings." };
  const list = (Array.isArray(tasks) ? tasks : []).filter((t) => t && t.task).slice(0, c.max);
  if (!list.length) return { ok: false, error: "No sub-agent tasks given." };
  const workerEntries = [roleEntry, ...(entries ?? [])].filter(Boolean);
  if (!workerEntries.length) return { ok: false, error: "No model available for sub-agents." };

  const workerDefs = (toolDefs({ excludeNames: WORKER_EXCLUDED }) ?? []);
  const workerCtx = { ...ctx };

  const runOne = async (t, idx) => {
    const id = `sa${idx + 1}`;
    const role = ROLES[t.role] ? t.role : "Analyst";
    // fast pool (Decider model) for read/fetch roles, smart pool (coder or chat model) for the rest
    const entry = (FAST_ROLES.has(role) && ctx.roleEntry?.("decider")) || workerEntries[0];
    const note = (state, text, result) => {
      try { emit?.({ subagent: { id, role, task: truncate(String(t.task), 200), state, note: text, result: result === undefined ? undefined : truncateDeep(result, 300) } }); } catch { /* UI only */ }
    };
    note("running", "started");
    const sys = `${ROLES[role]} You are sub-agent ${idx + 1} of ${list.length}, spawned by the Ket orchestrator. Subtask: ${truncate(String(t.task), 500)}. Full paths anywhere on the PC are allowed. Max ${MAX_STEPS} steps, then give your final report as plain text.`;
    const msgs = [
      { role: "system", text: sys },
      { role: "user", text: String(t.task) },
    ];
    const toolResults = [];
    let report = "";
    for (let step = 0; step < MAX_STEPS; step += 1) {
      if (signal?.aborted) { note("failed", "aborted"); return { id, role, task: t.task, report, toolResults, failed: "aborted" }; }
      const last = step === MAX_STEPS - 1;
      const req = {
        messages: msgs, tools: last ? undefined : workerDefs, maxTokens: 1500, temperature: 0.3, stream: false,
        url: entry.url, protocol: entry.protocol, model: entry.model, apiKey: entry.apiKey,
      };
      let res;
      try {
        res = await providers.completeWithFallback(req, () => {}, { signal, timeoutMs: 60000 });
        ctx.usage?.record?.(entry.id);
      } catch (e) {
        const msg = String(e?.message ?? e);
        note("failed", truncate(msg, 120));
        return { id, role, task: t.task, report, toolResults, failed: msg };
      }
      const calls = (res.toolCalls ?? []).slice(0, 3);
      if (res.text) report = res.text;
      if (!calls.length) break;
      msgs.push({ role: "assistant", text: res.text ?? "", toolCalls: calls });
      for (const call of calls) {
        const tool = findTool(call.name);
        let result;
        if (!tool || WORKER_EXCLUDED.includes(call.name)) result = { ok: false, error: `Unknown tool "${call.name}"` };
        else if (!canRun(tool, workerCtx, mode)) result = { ok: false, denied: true, error: "Not allowed for sub-agents in this mode. Report what you need and the orchestrator will do it." };
        else {
          try { result = await tool.run(call.args ?? {}, workerCtx); }
          catch (e) { result = { ok: false, error: String(e?.message ?? e) }; }
        }
        toolResults.push({ name: call.name, args: call.args, result });
        note("running", call.name, result);
        msgs.push({ role: "tool", toolCallId: call.id, toolName: call.name, text: JSON.stringify(truncateDeep(result, 3000)) });
      }
      msgs.push({ role: "user", text: "Continue from the tool results, or give your final report now (no preamble)." });
    }
    note("done", truncate(report, 160));
    return { id, role, task: t.task, report: report || "No report text returned.", toolResults, failed: "" };
  };

  const settled = await Promise.allSettled(list.map((t, i) => runOne(t, i)));
  const agents = settled.map((r, i) => r.status === "fulfilled"
    ? r.value
    : { id: `sa${i + 1}`, role: list[i].role ?? "Analyst", task: list[i].task, report: "", toolResults: [], failed: String(r.reason?.message ?? r.reason) });
  return { ok: true, agents };
}

/** Compact text for the orchestrator. */
function digest(agents) {
  return (agents ?? []).map((a, i) =>
    `SUB-AGENT ${i + 1} [${a.role}] - ${a.task}\n${a.failed ? `FAILED: ${a.failed}` : `report: ${truncate(a.report ?? "", 2500)}`}`
  ).join("\n\n");
}

module.exports = { runSubagents, digest, ROLES, WORKER_EXCLUDED, truncateDeep };