// KetCode V6.0 - PATCH 5: Autonomous plan -> act -> verify loop (headless engine).
// NOTE: the V6.0 spec text for TASK 5 was truncated mid-sentence; everything below the
// truncation point is implemented to the spec's stated contract (bounded loop, structured
// ledger, plan/act/verify/self-correct) with injection points for the orchestrator wiring.
//
// Guardrails honoured here:
//  - Cloud workers are UNTRUSTED: planning goes through cloud-pool (circuit breaker + strict
//    validator); a malformed/absent cloud plan falls back to a deterministic local plan.
//  - Local + deterministic tools are the source of truth: the DEFAULT act/verify step is a
//    `node --check` gate on the step's files; `opts.execute` / `opts.verify` inject the real
//    orchestrator (local model + tools.cjs) without this module ever spawning tools itself.
//  - Every mutating step is checkpointed first (PATCH 4) and rolled back when it fails
//    verification or exhausts its retries, so a bounded loop can never leave half-edits.
//  - The ledger lives STRICTLY inside the project root: <rootDir>\.ket\current-plan.json.
"use strict";
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { readJson, writeJsonAtomic, truncate, uid } = require("./util.cjs");
const cloudPool = require("./cloud-pool.cjs");
const checkpoint = require("./checkpoint.cjs");
const { runCriticReview } = require("./subagents.cjs");

const DEFAULTS = {
  maxSteps: 20,            // spec: bounded loop (also caps the length of a plan)
  maxRetriesPerStep: 3,    // spec: bounded self-correction attempts per step
  stepBudget: 0,           // V5.14.9: 0 = run every step; N = stop after N steps and PAUSE
  ledgerFile: ".ket/current-plan.json",
};
const STATUSES = ["pending", "in_progress", "verified", "failed"];
// V5.14.9: a run that stopped because the ledger says so. "paused" means: nothing failed,
// there is still work left, and running the same goal again RESUMES from the ledger.
const LEDGER_STATUSES = ["planning", "running", "paused", "partial", "complete", "failed", "aborted"];
const RESUMABLE = ["paused", "partial", "planning", "running"];

/** Structured task ledger — in-memory, persisted atomically after EVERY state change. */
class PlanLedger {
  constructor(rootDir, goal) {
    this.rootDir = path.resolve(String(rootDir ?? ""));
    this.file = path.join(this.rootDir, DEFAULTS.ledgerFile);
    this.data = readJson(this.file, null);
    const sameGoal = Boolean(this.data) && this.data.goal === goal && Array.isArray(this.data.steps) && this.data.steps.length > 0;
    // V5.14.9: RESUME instead of replanning. A paused/partial/planning ledger for the SAME
    // goal is picked up where it stopped; finished/verified steps are never redone. A
    // complete, failed or aborted ledger is still thrown away (a fresh run).
    this.resumed = Boolean(sameGoal) && RESUMABLE.includes(String(this.data.status));
    if (!this.resumed) {
      this.data = { goal: String(goal ?? ""), status: "planning", steps: [], createdAt: new Date().toISOString(), updatedAt: "", planSource: null, droppedSteps: 0 };
    } else {
      for (const st of this.data.steps) {
        if (st.status === "in_progress") { st.status = "pending"; st.error = null; }
        else if (st.status === "failed") { st.status = "pending"; st.error = null; st.retries = 0; }
      }
    }
  }
  get steps() { return this.data.steps; }
  persist(status) {
    if (status) this.data.status = status;
    this.data.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.file, this.data); // temp + rename: a crash never leaves a half-written ledger
    return this.data;
  }
  setGoalMeta(planSource, droppedSteps = 0) { this.data.planSource = planSource; this.data.droppedSteps = droppedSteps; }
  setSteps(steps) { this.data.steps = steps; this.persist("planning"); }
  find(id) { return this.data.steps.find((s) => s.id === id) ?? null; }
  update(id, patch) {
    const s = this.find(id);
    if (!s) return null;
    if (patch.status && !STATUSES.includes(patch.status)) throw new Error(`invalid ledger status "${patch.status}"`);
    Object.assign(s, patch);
    this.persist();
    return s;
  }
  buckets() {
    const out = { pending: [], in_progress: [], verified: [], failed: [] };
    for (const s of this.data.steps) (out[s.status] ?? out.pending).push(s);
    return out;
  }
  summary() {
    const b = this.buckets();
    return { total: this.data.steps.length, pending: b.pending.length, in_progress: b.in_progress.length, verified: b.verified.length, failed: b.failed.length };
  }
}

function normalizeStep(raw, idx) {
  const description = String(raw?.description ?? raw?.task ?? "").trim();
  if (!description) return null;
  return {
    id: String(raw?.id ?? `step${idx + 1}-${uid().slice(0, 6)}`),
    description: truncate(description, 500),
    files: (Array.isArray(raw?.files) ? raw.files : []).map((f) => String(f)).filter(Boolean).slice(0, 20),
    status: "pending", retries: 0, attempts: 0, result: null, error: null, checkpointId: null,
  };
}

/** Deterministic fallback plan — used when no explicit plan and no cloud planner answered. */
function localFallbackPlan(goal) {
  return [{ id: "step1", description: truncate(`Advance goal: ${goal}`, 500), files: [], status: "pending", retries: 0, attempts: 0, result: null, error: null, checkpointId: null }];
}

/** Cloud planner through the resilient pool; malformed/failed output => null => local fallback. */
async function planFromCloud(goal, opts, maxSteps) {
  if (!Array.isArray(opts.entries) || !opts.entries.length) return null; // no cloud configured: deterministic path
  const taskSpec = {
    kind: "analysis",
    prompt: `You are the planner for an autonomous coding harness working on: ${truncate(String(goal), 500)}\n` +
      `Break the goal into AT MOST ${maxSteps} small verifiable steps. Reply with ONLY valid JSON:\n` +
      `{"steps":[{"id":"s1","description":"one concrete step","files":["relative/path.ext"]}]}\n` +
      `No prose, no code fences, no placeholders.`,
    maxTokens: 1200,
  };
  const out = await cloudPool.dispatchWorkerTask(taskSpec, opts.entries, {
    signal: opts.signal, timeoutMs: opts.timeoutMs, breaker: opts.breaker,
    callProvider: opts.callProvider ?? undefined, onEvent: opts.onEvent,
  });
  if (!out.ok) return null; // fallbackToLocal: the local deterministic plan takes over
  return parsePlanJson(String(out.result?.text ?? ""), maxSteps);
}

function parsePlanJson(text, maxSteps) {
  const unfenced = text.replace(/```(?:json)?/gi, "").trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let obj = null;
  try { obj = JSON.parse(unfenced.slice(start, end + 1)); } catch { return null; }
  if (!obj || !Array.isArray(obj.steps) || !obj.steps.length) return null;
  const steps = obj.steps.slice(0, maxSteps).map(normalizeStep).filter(Boolean);
  return steps.length ? steps : null;
}

/** DEFAULT act step: the deterministic `node --check` gate (local source of truth, no tools). */
function defaultExecuteStep(step, ctx) {
  const issues = [];
  for (const rel of step.files ?? []) {
    const abs = path.resolve(ctx.rootDir, rel);
    let r;
    try { r = spawnSync(process.execPath, ["--check", abs], { timeout: 10000, encoding: "utf8", windowsHide: true }); }
    catch (e) { issues.push(`${rel}: ${e?.message ?? e}`); continue; }
    if (r.status !== 0) issues.push(`${rel}: ${(String(r.stderr ?? "").split(/\r?\n/).find(Boolean) ?? "syntax error").trim()}`);
  }
  return issues.length ? { ok: false, detail: issues.join("; ") } : { ok: true, detail: "nothing to check (deterministic gate)" };
}

/** DEFAULT verify step: same deterministic gate, run AFTER the critic so tests/critic never
 *  bless code that doesn't parse. opts.verify can inject `npm test`-style verification. */
function defaultVerifyStep(step, ctx) { return defaultExecuteStep(step, ctx); }

/**
 * spec TASK 5 entry point: runAutonomousTask(goal, opts).
 * PLAN (explicit > cloud > deterministic local fallback) -> ACT (checkpointed, bounded
 * retries, self-correcting) -> VERIFY (critic on the diff + deterministic gate) -> ledger
 * persisted at .ket\current-plan.json after every transition.
 * opts: { rootDir, entries, callProvider, breaker, signal, onEvent/emit, plan, execute,
 *         verify, critic, maxSteps, maxRetriesPerStep, timeoutMs }.
 */
async function runAutonomousTask(goal, opts = {}) {
  const rootDir = path.resolve(String(opts.rootDir ?? opts.projectDir ?? process.cwd()));
  const maxSteps = Math.max(1, Number(opts.maxSteps) || DEFAULTS.maxSteps);
  const maxRetries = Math.max(1, Number(opts.maxRetriesPerStep) || DEFAULTS.maxRetriesPerStep);
  const emit = opts.onEvent ?? opts.emit;
  const note = (text) => { try { emit?.({ autonomous: { goal: truncate(String(goal), 120), note: String(text) } }); } catch { /* UI only */ } };
  const ledger = new PlanLedger(rootDir, goal);
  const resumed = ledger.resumed === true;

  // ---- PLAN (skipped when a paused ledger for this goal was found) -------
  let steps = null;
  let planSource = "local";
  if (resumed) {
    steps = ledger.steps;
    planSource = String(ledger.data.planSource ?? "resumed");
    note(`resuming from ledger: ${steps.length} step(s), ${ledger.summary().verified} already verified`);
  }
  if (!steps && Array.isArray(opts.plan) && opts.plan.length) {
    steps = opts.plan.map(normalizeStep).filter(Boolean).slice(0, maxSteps);
    planSource = "explicit";
  }
  if (!steps || !steps.length) {
    const cloudPlan = await planFromCloud(goal, opts, maxSteps);
    if (cloudPlan) { steps = cloudPlan; planSource = "cloud"; }
  }
  if (!steps || !steps.length) steps = localFallbackPlan(goal); // fallback guarantee: never crash on a dead planner

  // a resumed plan keeps the dropped-step count it was created with (recomputing it from
  // opts.plan gave 0, so the same run reported "partial" once and "complete" on the retry)
  const dropped = resumed
    ? (Number(ledger.data.droppedSteps) || 0)
    : Math.max(0, (Array.isArray(opts.plan) ? opts.plan.length : 0) - steps.length);
  ledger.setGoalMeta(planSource, dropped);
  ledger.setSteps(steps);
  if (!resumed) note(`plan ready (${planSource}, ${steps.length} step(s))`);

  // ---- ACT + VERIFY (bounded loop) --------------------------------------
  // NOTE: the DEFAULT act step only runs `node --check` on the step files. It does NOT
  // edit any file. Real edits happen only when the caller injects opts.execute.
  const execute = typeof opts.execute === "function" ? opts.execute : defaultExecuteStep;
  const verify = typeof opts.verify === "function" ? opts.verify : defaultVerifyStep;
  let aborted = false;
  // V5.14.9: a bounded step budget. When it runs out with work still pending, the ledger is
  // written as "paused" (NOT "failed") so running the same goal again resumes the plan.
  const budgetRaw = Math.max(0, Math.round(Number(opts.stepBudget) || 0));
  const budget = budgetRaw > 0 ? budgetRaw : Math.max(1, ledger.steps.length);
  let executed = 0;
  let paused = false;
  for (const step of ledger.steps) {
    if (opts.signal?.aborted) { aborted = true; note("aborted by caller signal"); break; }
    if (step.status === "verified") { note(`step ${step.id} already verified, skipped`); continue; }
    if (executed >= budget) {
      paused = true;
      note(`step budget reached (${budget}); pausing - re-run the same goal to resume`);
      break;
    }
    executed += 1;
    const ctx = { rootDir, ledger, opts, emit, note };
    ledger.update(step.id, { status: "in_progress", attempts: 0, error: null });

    // Checkpoint BEFORE any mutation so a failed step can be reverted cleanly.
    let cpId = null;
    if ((step.files ?? []).length) {
      const cp = await checkpoint.createCheckpoint(rootDir, `auto-${step.id}`, step.files);
      if (cp.ok) { cpId = cp.id; ledger.update(step.id, { checkpointId: cpId }); }
    }

    let ok = false;
    let lastError = null;
    let okDetail = "";
    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      ledger.update(step.id, { attempts: attempt });
      let actRes = null;
      try { actRes = await execute({ ...step }, ctx); }
      catch (e) { actRes = { ok: false, detail: `execute threw: ${e?.message ?? e}` }; }
      if (!actRes?.ok) { lastError = actRes?.detail ?? "step execution failed"; note(`step ${step.id} attempt ${attempt}/${maxRetries} failed: ${truncate(lastError, 120)}`); continue; }

      // Critic gate on the diff the step produced (bounded cloud worker, PATCH 3).
      const diff = actRes.diff ?? null;
      if (diff && opts.critic !== false) {
        let criticRes = null;
        try {
          criticRes = await runCriticReview(goal, String(diff), {
            rootDir, entries: opts.entries, callProvider: opts.callProvider, breaker: opts.breaker,
            signal: opts.signal, timeoutMs: opts.timeoutMs, onEvent: emit,
          });
        } catch (e) { criticRes = { verdict: "FAIL", issues: [], parseError: String(e?.message ?? e) }; }
        if (criticRes?.verdict === "FAIL") {
          lastError = `critic FAIL: ${truncate(JSON.stringify(criticRes.issues ?? []), 300)}${criticRes.parseError ? ` (${criticRes.parseError})` : ""}${criticRes.gate ? ` [gate: ${criticRes.gate}]` : ""}`;
          note(`step ${step.id} attempt ${attempt}/${maxRetries} rejected by critic`);
          continue; // self-correct: another bounded attempt
        }
      }

      // Final deterministic verification — the ONLY source of truth for "verified".
      let vRes = null;
      try { vRes = await verify({ ...step }, ctx); }
      catch (e) { vRes = { ok: false, detail: `verify threw: ${e?.message ?? e}` }; }
      if (!vRes?.ok) { lastError = vRes?.detail ?? "verification failed"; note(`step ${step.id} verification failed: ${truncate(lastError, 120)}`); break; }

      okDetail = String(actRes?.detail ?? "");
      ok = true;
      break;
    }

    if (ok) {
      // lastError belongs to a FAILED attempt: a step that passed on attempt 2 must not be
      // written as verified with the attempt-1 error in "result".
      ledger.update(step.id, { status: "verified", result: truncate(okDetail, 200) || null, error: null });
      note(`step ${step.id} verified`);
    } else {
      if (cpId) { try { await checkpoint.rollbackCheckpoint(rootDir, cpId); } catch { /* best effort */ } }
      ledger.update(step.id, { status: "failed", error: truncate(String(lastError ?? "step failed"), 300) });
      note(`step ${step.id} FAILED after bounded retries${cpId ? " (checkpoint rolled back)" : ""}`);
    }
  }

  // ---- Ledger status ----------------------------------------------------
  const summary = ledger.summary();
  let status;
  if (aborted) status = "aborted";
  else if (summary.failed === 0 && summary.pending === 0 && summary.in_progress === 0 && ledger.data.droppedSteps === 0) status = "complete";
  else if (paused && summary.failed === 0) status = "paused";     // nothing failed, work left
  else if (summary.verified > 0) status = "partial";
  else status = "failed";
  ledger.persist(status);
  note(`run ${status}: ${summary.verified}/${summary.total} verified`);
  return {
    ok: status === "complete", status, resumed, paused, budget,
    goal: ledger.data.goal, planSource, droppedSteps: ledger.data.droppedSteps,
    steps: ledger.steps, summary, ledgerFile: ledger.file,
    remaining: summary.pending + summary.in_progress,
  };
}

module.exports = { runAutonomousTask, PlanLedger, parsePlanJson, localFallbackPlan, defaultExecuteStep, DEFAULTS, STATUSES, LEDGER_STATUSES, RESUMABLE };