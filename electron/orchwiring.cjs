"use strict";
// KetCode V5.14.8 - the live wiring for the orchestrator: real models, real sub-agents,
// real verify-or-rollback. main.cjs only registers it.
//
//   plan    -> the picked model (your local Qwen 4 by default) returns JSON tasks
//   delegate-> subagents.cjs runs one cloud sub-agent per batch, with the full toolset
//   review  -> the picked model reads the reports and says done / not done
//   advise  -> a free web AI reads the CODE and returns numbered points
//   apply   -> one agent turn applies those points with real tool calls
//   verify  -> selfedit.cjs: node --check (+ tests/build when those files changed)
//   rollback-> selfedit.cjs restores the snapshot when verify fails
const path = require("node:path");
const { createOrchestrator, adviseWithFrontier, changedFiles } = require("./orchestrator.cjs");
const selfedit = require("./selfedit.cjs");
const providers = require("./providers.cjs");
const subagents = require("./subagents.cjs");

const PLAN_SYSTEM = [
  "You are the planner of an autonomous coding loop on Windows.",
  "Split the goal into 1 to 4 small steps. Each step names the files it touches.",
  "Reply with ONLY JSON, no prose and no code fences:",
  '{"tasks":[{"title":"short name","detail":"exact instruction for the coder","role":"Coder","files":["path/to/file"]}]}',
  'If the goal is already complete, reply {"done":true,"summary":"why"} instead.',
].join("\n");

const REVIEW_SYSTEM = [
  "You are Stage 2 mechanical diff filter (Stage 1 deterministic syntax/test checks already passed).",
  "Inspect the UNIFIED DIFF (with surrounding context) against GOAL and CHANGED FILES.",
  "Check ONLY mechanical defects: (1) touched files match goal, (2) imports/requires and renamed callers resolve, (3) no obvious TDZ, missing await, or off-by-one bugs.",
  "Do NOT rubber-stamp prose reports — judge ONLY the diff.",
  "Reply with ONLY JSON: {\"done\":true|false,\"note\":\"one concrete line\"}.",
].join("\n");

function parseJsonLoose(text) {
  const s = String(text === undefined || text === null ? "" : text).replace(/```[a-z]*\n?/gi, "").replace(/```/g, "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); } catch { return null; }
}

function entryIdForRole(stores, role) {
  if (!role) return "";
  try { return String(stores.settings.get()?.pipeline?.roles?.[role] || "").trim(); } catch { return ""; }
}

/** The model pool for one orchestrator job. `role` (planner | verifier | coder) puts the
 *  matching role entry FIRST, so planning/reviewing actually use the models the user assigned
 *  in Settings → Models instead of always falling onto the composer pick. The composer pick and
 *  the fallback order stay behind it, so a role that is unset behaves exactly as before. */
function entriesFor(stores, role = "") {
  const cfg = stores.settings.get().models || {};
  const picks = [
    entryIdForRole(stores, role),
    cfg.pick,
    ...(cfg.fallbackOrder ?? []),
  ].flat().filter((x) => x && x !== "auto");
  const out = [];
  for (const id of picks) {
    const s = stores.keystore.secret(id);
    if (s && !out.some((e) => e.url === s.url && e.model === s.model)) out.push(s);
  }
  if (!out.length) { const first = stores.keystore.first(); if (first) out.push(first); }
  return out;
}

/** One plain (no tools) model call on the picked model. */
async function askModel(stores, { system, user, signal, maxTokens = 1200, timeoutMs = 120000, role = "" } = {}) {
  const entries = entriesFor(stores, role);
  if (!entries.length) throw new Error("No model is set up - add one under the box first.");
  const e = entries[0];
  const res = await providers.completeWithFallback({
    messages: [{ role: "system", text: system }, { role: "user", text: user }],
    maxTokens, temperature: 0.2, stream: false,
    url: e.url, protocol: e.protocol, model: e.model, apiKey: e.apiKey,
  }, () => {}, { signal, timeoutMs });
  try { stores.usage?.record?.(e.id); } catch { /* usage is best effort */ }
  return String((res && res.text) || "").trim();
}

/** Which checks make sense for these files (keeps verify fast and still real). */
function checksFor(files) {
  const list = (files || []).map((f) => String(f).replace(/\\/g, "/"));
  const checks = ["syntax"];
  if (list.some((f) => /^(electron|test|scripts)\//.test(f) || /\.test\.m?js$/i.test(f))) checks.push("test");
  if (list.some((f) => /^src\//.test(f))) checks.push("build");
  return checks;
}

function toolFiles(toolResults) {
  const out = [];
  for (const t of toolResults || []) {
    if (!t || !t.result) continue;
    const name = String(t.name || "");
    if (name !== "write_file" && name !== "edit_file" && name !== "apply_patch") continue;
    if (t.result.ok === false || t.result.denied) continue;
    const p = t.result.path || t.args?.path || t.args?.file_path || t.args?.filePath;
    if (p && out.indexOf(String(p)) < 0) out.push(String(p));
  }
  return out;
}

function registerOrchestratorIpc({ ipcMain, stores, app, agentContext, getWindow }) {
  const runs = new Map(); // runId -> orchestrator

  const send = (runId, payload) => {
    try {
      const win = typeof getWindow === "function" ? getWindow() : null;
      if (win && !win.isDestroyed()) win.webContents.send("orchestrator:event", { runId, ...payload });
    } catch { /* window gone */ }
  };

  function buildDeps(runId, signal) {
    const projectDir = stores.settings.get().projects.current || app.getAppPath();
    const safe = selfedit.makeSafeApplier({ rootDir: projectDir, storeDir: path.join(stores.dir, "selfedit") });
    return {
      emit: (evt) => send(runId, evt),

      async plan({ goal, round, advice, changed, signal: sig }) {
        const user = [
          "GOAL:", goal, "",
          "ROUND: " + round,
          "FILES ALREADY CHANGED:", (changed || []).join(", ") || "(none yet)", "",
          "REVIEW POINTS FROM THE LAST ROUND:", (advice || []).length ? advice.map((p, i) => (i + 1) + ". " + p).join("\n") : "(none yet)",
        ].join("\n");
        const text = await askModel(stores, { system: PLAN_SYSTEM, user, signal: sig || signal, role: "planner" });
        const obj = parseJsonLoose(text);
        if (!obj) return { tasks: [{ title: "Do the goal", detail: goal, role: "Coder", files: [] }] };
        return obj;
      },

      async delegate({ tasks, signal: sig }) {
        const plannedFiles = (tasks || []).flatMap((t) => t.files || []);
        if (plannedFiles.length) safe.snapshot(plannedFiles);
        const list = (tasks || []).map((t) => ({
          role: t.role || "Coder",
          task: [t.detail || t.title, "Files to change: " + ((t.files || []).length ? t.files.join(", ") : "choose the right files"), "Do only this step. Make the real edits with tools."].join("\n"),
        }));
        const entries = entriesFor(stores, "coder");
        const r = await subagents.runSubagents(list, {
          ctx: agentContext(), entries, emit: (e) => send(runId, e), signal: sig || signal, mode: "auto",
        });
        const agents = Array.isArray(r && r.agents) ? r.agents : [];
        const out = tasks.map((t, i) => {
          const a = agents[i] || {};
          return {
            id: t.id,
            role: a.role || t.role,
            report: a.report || "",
            files: a.filesChanged || toolFiles(a.toolResults),
            ran: a.ran || (a.toolResults || []).filter((x) => x && x.name === "run_command").map((x) => ({ cmd: x.args?.command || "run_command" })),
            failed: a.failed || "",
          };
        });
        if (!r || r.ok === false) out.push({ id: "legacy", role: "engine", failed: String((r && r.error) || "the sub-agent engine failed") });
        const touched = changedFiles(out);
        const diff = touched.length ? safe.diff({ files: touched, maxChars: 12000 }) : "";
        if (diff && out[0]) out[0].diff = diff;
        return out;
      },

      async review({ goal, round: _round, results, changed, signal: sig }) {
        const files = Array.isArray(changed) ? changed : [];
        if (files.length) {
          const pre = safe.verify({ files, checks: checksFor(files) });
          if (!pre.ok) return { done: false, note: "Stage 1 deterministic verify failed: " + pre.reason };
        }
        const diff = (files.length ? safe.diff({ files, maxChars: 10000 }) : "") || (results || []).map((r) => r.diff || "").filter(Boolean).join("\n\n");
        const reports = (results || []).map((r, i) => "AGENT " + (i + 1) + " [" + (r.role || "Coder") + "]\n" + String(r.report || r.failed || "(no report)").slice(0, 600)).join("\n\n");
        const user = ["GOAL:", goal, "", "STAGE 1 VERIFY: " + (files.length ? "PASS" : "SKIPPED (no files)"), "CHANGED FILES:", files.join(", ") || "(none)", "", "UNIFIED DIFF:", diff || "(no diff captured)", "", "WORKER NOTES:", reports || "(none)"].join("\n");
        const text = await askModel(stores, { system: REVIEW_SYSTEM, user, signal: sig || signal, maxTokens: 400, role: "verifier" });
        const obj = parseJsonLoose(text);
        if (!obj) return { done: false, note: "review gave no JSON" };
        return { done: obj.done === true, note: String(obj.note || "") };
      },

      async advise({ goal, code, changed, signal: sig }) {
        const services = ["chatgpt", "gemini", "deepseek"];
        return adviseWithFrontier({
          goal, code, changed, services, signal: sig || signal, perServiceMs: 150000,
          ask: async (service, prompt, opts) => {
            const r = await stores.webConsult.ask(prompt, { serviceId: service, timeoutMs: opts?.timeoutMs ?? 150000 });
            if (!r) return { ok: false, reason: "no answer" };
            return { ok: r.ok !== false, answer: r.answer || r.text || "", service: r.service || service, reason: r.reason || r.error || "" };
          },
        });
      },

      async apply({ goal, points, changed, signal: sig }) {
        // snapshot BEFORE the apply turn, so a failed edit can be undone
        safe.snapshot(changed || []);
        const text = [
          goal, "", "Apply these review points now, with real tool calls. Do not explain, just do it.",
          (points || []).map((p, i) => (i + 1) + ". " + p).join("\n"),
        ].join("\n");
        const entries = entriesFor(stores, "coder");
        const engine = require("./engine/index.cjs");
        const ctx = agentContext();
        const adapters = require("./engine/adapters.cjs").createLiveAdapters({ entries, settings: stores.settings, ctx, stores, sessionId: runId, signal: sig || signal });
        const r = await engine.runTurn({
          ...adapters,
          history: [], convSummary: "", userText: text, mode: "auto",
          entries, primaryId: entries[0] && entries[0].id,
          settings: stores.settings, ctx, signal: sig || signal,
          onEvent: (e) => send(runId, e),
        });
        return { files: toolFiles(r && r.toolResults) };
      },

      async verify({ files }) {
        return safe.verify({ files, checks: checksFor(files) });
      },

      async rollback() {
        return safe.rollback();
      },
    };
  }

  ipcMain.handle("orchestrator:run", async (_e, { goal, maxRounds } = {}) => {
    const runId = "orch-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const ctl = new AbortController();
    const deps = buildDeps(runId, ctl.signal);
    const orch = createOrchestrator({ deps, maxRounds, signal: ctl.signal });
    runs.set(runId, orch);
    try {
      const result = await orch.run(goal);
      return { ok: result.ok !== false, runId, ...result };
    } catch (err) {
      return { ok: false, runId, status: "failed", reason: String((err && err.message) || err) };
    } finally {
      runs.delete(runId);
    }
  });

  ipcMain.handle("orchestrator:stop", (_e, runId) => {
    if (runId && runs.has(runId)) { runs.get(runId).stop("stopped by the user"); return { ok: true }; }
    for (const orch of runs.values()) orch.stop("stopped by the user");
    return { ok: true };
  });

  return { runs };
}

module.exports = { registerOrchestratorIpc, entriesFor, checksFor, parseJsonLoose, toolFiles };
