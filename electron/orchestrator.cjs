"use strict";
// KetCode V5.14.8 - the orchestrator: ONE explicit loop with a visible plan and a stage strip.
//
//   plan (local model) -> delegate (cloud sub-agents write the code)
//   -> review (the local model reads the result) -> advise (a free web AI sees the CODE
//   itself and returns concrete points) -> apply -> verify -> rollback on failure -> next round.
//
// Every side effect is injected, so the loop runs with fakes in test/ and never opens a
// network call of its own. ONE AbortController covers the parent turn, planning, every
// sub-agent and every web-AI call, so Stop is instant.
const STAGES = Object.freeze({
  IDLE: "idle", PLAN: "plan", DELEGATE: "delegate", REVIEW: "review",
  ADVISE: "advise", APPLY: "apply", VERIFY: "verify",
  DONE: "done", FAILED: "failed", STOPPED: "stopped",
});

const NEXT_BY_STAGE = Object.freeze({
  plan: "delegate", delegate: "review", review: "advise", advise: "apply", apply: "verify", verify: "next round",
});

const MAX_ADVICE_POINTS = 8;
const MAX_CODE_CHARS = 12000;
const MAX_ADVICE_CHARS = 6000;
const MAX_PARALLEL = 3;
const DEFAULT_MAX_ROUNDS = 4;
const MAX_ROUNDS_CAP = 30;
const MAX_POINT_CHARS = 300;

function clip(value, n) {
  const s = String(value === undefined || value === null ? "" : value);
  const max = Math.max(0, Number(n) || 0);
  return s.length > max ? s.slice(0, Math.max(0, max - 3)) + "..." : s;
}

/** Keeps the start AND the end of a long block, so a marker at either end survives. */
function clipBoth(value, n) {
  const s = String(value === undefined || value === null ? "" : value);
  const max = Math.max(0, Number(n) || 0);
  if (s.length <= max) return s;
  if (max <= 40) return clip(s, max);
  const tail = Math.floor(max * 0.3);
  const head = Math.max(20, max - 40 - tail);
  return s.slice(0, head) + "\n...\n" + s.slice(s.length - tail);
}

function asFiles(v) {
  const list = Array.isArray(v) ? v : (typeof v === "string" && v ? [v] : []);
  const out = [];
  for (const raw of list) {
    const s = String(raw === undefined || raw === null ? "" : raw).trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (s && out.indexOf(s) < 0) out.push(s);
  }
  return out;
}

/** ORCH-05: Windows NTFS is case-insensitive, so `src/App.jsx` and `src/app.jsx` are ONE
 *  file. Two parallel writers would collide, so the batch planner compares folded keys. */
function fileKey(f, caseInsensitive = true) {
  const s = String(f === undefined || f === null ? "" : f).replace(/\\/g, "/").replace(/^\.\//, "");
  return caseInsensitive ? s.toLowerCase() : s;
}

function normTask(t, i) {
  const o = t && typeof t === "object" ? t : {};
  const index = Number.isFinite(i) ? i : 0;
  const title = o.title || o.task || "Step " + (index + 1);
  return {
    id: String(o.id || "t" + (index + 1)),
    title: clip(title, 120),
    detail: String(o.detail || o.task || title || ""),
    role: String(o.role || "Coder"),
    files: asFiles(o.files || o.targets || o.paths),
    state: "pending",
  };
}

function planBatches(tasks, { maxParallel = MAX_PARALLEL, caseInsensitive = true } = {}) {
  const cap = Math.max(1, Math.min(Number(maxParallel) || 1, 6));
  const batches = [];
  const usedKeys = (batch) => {
    const used = new Set();
    for (const other of batch) for (const f of other.files || []) used.add(fileKey(f, caseInsensitive));
    return used;
  };
  for (const t of tasks || []) {
    if (!t || !t.files || !t.files.length) { batches.push([t]); continue; }
    let placed = false;
    for (const batch of batches) {
      if (batch.length >= cap) continue;
      const used = usedKeys(batch);
      const own = t.files.map((f) => fileKey(f, caseInsensitive));
      if (own.some((f) => used.has(f))) continue; // same file (any case) -> never parallel
      batch.push(t);
      placed = true;
      break;
    }
    if (!placed) batches.push([t]);
  }
  return batches;
}

function changedFiles(results) {
  const out = [];
  for (const r of results || []) {
    for (const f of asFiles((r && (r.files || r.filesChanged || r.files_changed)) || [])) {
      if (out.indexOf(f) < 0) out.push(f);
    }
  }
  return out;
}

/** ORCH-06: the code budget is split FAIRLY across every non-empty result, so the first
 *  task can never eat the whole 12k and starve the others. */
function codeFromResults(results, { maxChars = MAX_CODE_CHARS } = {}) {
  const items = [];
  for (const r of results || []) {
    if (!r || typeof r !== "object") continue;
    const body = String(r.diff || r.code || r.patch || "").trim();
    if (!body) continue;
    const name = asFiles(r.files)[0] || String(r.id || "change");
    items.push({ name, body });
  }
  if (!items.length) return "";
  const total = Math.max(200, Number(maxChars) || MAX_CODE_CHARS);
  const perItem = Math.max(200, Math.floor((total - items.length * 24) / items.length));
  const parts = items.map((it) => "== " + it.name + " ==\n" + clipBoth(it.body, perItem));
  return clip(parts.join("\n\n"), total);
}

function evidenceFor(result) {
  const r = result && typeof result === "object" ? result : {};
  const files = asFiles(r.files || r.filesChanged || r.files_changed);
  const ranList = Array.isArray(r.ran) ? r.ran : [];
  const ran = ranList
    .map((x) => (typeof x === "string" ? x : (x && (x.cmd || x.command)) || ""))
    .map((x) => clip(x, 200))
    .filter(Boolean);
  const failed = !!(r.failed || r.error || r.status === "failed");
  const verdict = failed ? "failed" : (files.length ? "changed" : "report-only");
  return { id: String(r.id || ""), files, ran, failed, verdict };
}

// ORCH-10: only an ACTIVE, first-person write claim counts ("I wrote x.js", "saved the file
// x.js"). Passive read-only prose ("who created electron/agent.cjs") is never accused.
const CLAIM_WRITE_RE = /(?:\b(?:i|we)\s+(?:have\s+|just\s+|already\s+)?(?:wrote|written|saved|created|updated|edited|modified|patched|applied|added)\b|\b(?:wrote|saved|created|updated|edited|modified|patched|applied)\s+(?:the\s+)?(?:file|files|changes?)\b)[^.\n]{0,80}\.[a-z0-9]{1,8}\b/i;
const CLAIM_TEST_RE = /\b(?:tests?\s+(?:pass|passed|passing|green)|all\s+tests|exit\s+code\s*0|ran\s+the\s+tests?|build\s+succeeded)\b/i;

function findFabrication(result) {
  const report = String((result && (result.report || result.notes)) || "");
  if (!report) return null;
  const ev = evidenceFor(result);
  if (!ev.files.length && CLAIM_WRITE_RE.test(report)) return "claims a file write but no tool result lists a changed file";
  if (!ev.ran.length && CLAIM_TEST_RE.test(report)) return "claims a test run but no tool result ran a command";
  return null;
}

const ADVICE_NOISE_RE = /^(?:no changes? (?:needed|required)|(?:it )?looks good|nothing to change|nothing to improve|approved|pass|lgtm)\b/i;

function parseAdvice(text, max = MAX_ADVICE_POINTS) {
  const limit = Math.max(1, Number(max) || MAX_ADVICE_POINTS);
  const cleaned = String(text === undefined || text === null ? "" : text)
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/```/g, "");
  const out = [];
  const seen = new Set();
  const push = (point) => {
    const p = clip(String(point || "").trim().replace(/\s+/g, " "), MAX_POINT_CHARS);
    if (p.length < 3 || ADVICE_NOISE_RE.test(p)) return;
    const key = p.toLowerCase().slice(0, 120);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  for (const raw of cleaned.split(/\r?\n/)) {
    const line = String(raw || "").trim();
    if (!line) continue;
    // ORCH-02: no upper bound here - a long bullet is kept and clipped inside push()
    const m = /^(?:\d+[.)]|[-*\u2022])\s+(.{3,})$/.exec(line);
    if (m) push(m[1]);
    if (out.length >= limit) break;
  }
  if (!out.length) {
    for (const part of cleaned.split(/(?<=[.!?])\s+/)) {
      if (part.trim().length >= 20) push(part);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function buildAdvicePrompt(goal, code, changed) {
  const files = asFiles(changed);
  return [
    "You are a senior code reviewer. Review the code below and say how to make it better.",
    "Rules: review the CODE, not a description of it. Be concrete and short.",
    "Answer with 3 to 6 numbered points, one line each, each naming the file and the exact change.",
    "If the code is already correct, answer exactly: NOTHING TO CHANGE",
    "",
    "GOAL:",
    clip(goal, 1500),
    "",
    "FILES CHANGED:",
    files.length ? files.join(", ") : "(none reported)",
    "",
    "CODE:",
    code && String(code).trim() ? clip(code, MAX_CODE_CHARS) : "(no code was returned by the sub-agent)",
  ].join("\n");
}

/**
 * One web-AI call with a hard timeout. ORCH-07: the timeout aborts a PER-CALL child
 * controller, so a hung web AI really cancels instead of leaving a zombie request.
 */
function askWithTimeout(ask, service, prompt, { signal = null, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const ctl = new AbortController();
    let done = false;
    let timer = null;
    function finish(err, value) {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { signal?.removeEventListener?.("abort", onAbort); } catch { /* ignore */ }
      if (err) reject(err); else resolve(value);
    }
    const abortChild = () => { try { ctl.abort(); } catch { /* ignore */ } };
    const onAbort = () => { abortChild(); const e = new Error("stopped"); e.aborted = true; finish(e); };
    timer = setTimeout(() => {
      abortChild();
      const e = new Error("timed out after " + Math.round(timeoutMs / 1000) + " s");
      e.timedOut = true;
      finish(e);
    }, Math.max(1000, Number(timeoutMs) || 120000));
    if (timer.unref) timer.unref();
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      try { signal.addEventListener("abort", onAbort, { once: true }); } catch { /* ignore */ }
    }
    Promise.resolve()
      .then(() => ask(service, prompt, { signal: ctl.signal, timeoutMs }))
      .then((v) => finish(null, v), (e) => finish(e || new Error("failed")));
  });
}

async function adviseWithFrontier({
  goal = "", code = "", changed = [], services = ["chatgpt", "gemini"],
  ask = null, signal = null, perServiceMs = 120000, maxPoints = MAX_ADVICE_POINTS,
} = {}) {
  const out = { ok: false, service: "", points: [], text: "", failures: [], reason: "" };
  if (typeof ask !== "function") { out.reason = "no web AI is available"; return out; }
  const order = (Array.isArray(services) ? services : []).map((s) => String(s || "")).filter(Boolean);
  if (!order.length) { out.reason = "no web AI is available"; return out; }
  const prompt = buildAdvicePrompt(goal, code, changed);
  for (const service of order) {
    if (signal && signal.aborted) { out.reason = "stopped"; return out; }
    try {
      const r = await askWithTimeout(ask, service, prompt, { signal, timeoutMs: perServiceMs });
      const answer = String((r && (r.answer || r.text)) || "").trim();
      if (!r || r.ok === false || !answer) {
        out.failures.push({ service, reason: clip((r && (r.reason || r.error)) || "no answer", 200) });
        continue;
      }
      out.ok = true;
      out.service = String(r.service || service);
      out.text = clip(answer, MAX_ADVICE_CHARS);
      out.points = parseAdvice(answer, maxPoints);
      return out;
    } catch (e) {
      // ORCH-08: a stop is a stop, not "every web AI failed"
      if ((signal && signal.aborted) || (e && e.aborted)) { out.reason = "stopped"; return out; }
      out.failures.push({ service, reason: clip((e && e.message) || e, 200) });
    }
  }
  out.reason = "every web AI failed: " + out.failures.map((f) => f.service + ": " + f.reason).join("; ");
  return out;
}

function createOrchestrator({ deps = {}, maxRounds = DEFAULT_MAX_ROUNDS, signal = null } = {}) {
  const own = new AbortController();
  const treeSignal = signal ? (typeof AbortSignal.any === "function" ? AbortSignal.any([signal, own.signal]) : own.signal) : own.signal;
  const limit = Math.max(1, Math.min(Number(maxRounds) || DEFAULT_MAX_ROUNDS, MAX_ROUNDS_CAP));
  const d = deps && typeof deps === "object" ? deps : {};
  const state = {
    status: STAGES.IDLE, stage: STAGES.IDLE, round: 0, maxRounds: limit,
    now: "", next: "", plan: [], history: [], changed: [], advice: [], reason: "", verified: false,
  };

  const emit = (evt) => {
    try {
      d.emit?.({ orchestrator: {
        status: state.status, stage: state.stage, round: state.round, maxRounds: state.maxRounds,
        now: state.now, next: state.next, plan: state.plan.map((p) => ({ ...p })),
        changed: state.changed.slice(), history: state.history.slice(-20), reason: state.reason,
        ...(evt || {}),
      } });
    } catch { /* the UI must never break the loop */ }
  };

  function setStage(stage, text) {
    state.stage = stage;
    if (text) state.now = String(text);
    state.next = NEXT_BY_STAGE[stage] || "";
    emit({ current: state.stage, currentNote: state.now });
  }

  function finish(status, reason) {
    state.status = status;
    state.stage = status;
    state.reason = String(reason || "");
    state.now = state.reason;
    state.next = "";
    emit({ status, final: true });
    return {
      ok: status === STAGES.DONE,
      status,
      rounds: state.round,
      reason: state.reason,
      verified: state.verified === true,
      changed: state.changed.slice(),
      advice: state.advice.slice(),
      plan: state.plan.map((p) => ({ ...p })),
      history: state.history.slice(),
      state: { ...state, plan: state.plan.map((p) => ({ ...p })) },
    };
  }

  function note(kind, text) {
    state.history.push({ round: state.round, kind: String(kind || "note"), text: clip(text, 300) });
    if (state.history.length > 200) state.history.splice(0, state.history.length - 200);
  }

  function addChanged(files) {
    for (const f of asFiles(files)) if (state.changed.indexOf(f) < 0) state.changed.push(f);
  }

  /** ONE verify point, used by every path that reaches DONE (ORCH-01) and by every round. */
  async function verifyNow(round) {
    if (!d.verify || !state.changed.length) return true;
    setStage(STAGES.VERIFY, "checking " + state.changed.length + " changed file(s)");
    let v = null;
    try { v = await d.verify({ files: state.changed.slice(), round, signal: treeSignal }); }
    catch (e) { v = { ok: false, reason: clip((e && e.message) || e, 200) }; }
    if (v && v.ok === false) {
      note("verify-failed", v.reason || "verification failed");
      if (d.rollback) {
        try { await d.rollback({ files: state.changed.slice(), round }); note("rollback", "restored the previous files"); }
        catch { /* the report below still says it failed */ }
      }
      state.verified = false;
      finish(STAGES.FAILED, "verification failed: " + (v.reason || "the tests or the build failed") + " - the changes were rolled back");
      return false;
    }
    state.verified = true;
    note("verified", "verification passed");
    return true;
  }

  async function run(goal) {
    const text = String(goal === undefined || goal === null ? "" : goal).trim();
    if (!text) return finish(STAGES.FAILED, "no goal was given");
    if (treeSignal.aborted) return finish(STAGES.STOPPED, "stopped by the user");
    state.status = "running";
    let lastAdvice = [];

    for (let round = 1; round <= limit; round += 1) {
      if (treeSignal.aborted) return finish(STAGES.STOPPED, "stopped by the user");
      state.round = round;

      setStage(STAGES.PLAN, round === 1 ? "the local model is planning" : "the local model is re-planning with the advice");
      let plan = null;
      try {
        // ORCH-03: planning gets the tree signal, so Stop cancels it immediately
        plan = await d.plan?.({ goal: text, round, advice: lastAdvice.slice(), changed: state.changed.slice(), signal: treeSignal });
      } catch (e) {
        if (treeSignal.aborted) return finish(STAGES.STOPPED, "stopped by the user");
        return finish(STAGES.FAILED, "planning failed: " + clip((e && e.message) || e, 200));
      }
      if (treeSignal.aborted) return finish(STAGES.STOPPED, "stopped by the user");
      plan = plan && typeof plan === "object" ? plan : {};
      const tasks = (Array.isArray(plan.tasks) ? plan.tasks : []).map(normTask);
      state.plan = tasks.map((t) => ({ id: t.id, title: t.title, files: t.files.slice(), state: "pending" }));
      if (plan.done === true || !tasks.length) {
        // a plan that says "done" still needs a passing verify before we claim DONE
        if (!(await verifyNow(round))) return finish(STAGES.FAILED, state.reason);
        return finish(STAGES.DONE, plan.summary || (tasks.length ? "the local model says the work is done" : "the local model planned nothing more"));
      }

      const batches = planBatches(tasks);
      const results = [];
      for (const batch of batches) {
        if (treeSignal.aborted) return finish(STAGES.STOPPED, "stopped by the user");
        setStage(STAGES.DELEGATE, batch.length > 1 ? batch.length + " sub-agents in parallel" : "sub-agent: " + batch[0].title);
        let out = null;
        try {
          out = await d.delegate?.({ tasks: batch, round, signal: treeSignal });
        } catch (e) {
          out = [{ id: batch[0].id, role: batch[0].role, failed: clip((e && e.message) || e, 200) }];
        }
        const list = Array.isArray(out) ? out : ((out && out.agents) || []);
        for (const raw of list) {
          const rec = raw && typeof raw === "object" ? { ...raw } : { report: String(raw || "") };
          const fab = findFabrication(rec);
          rec.fabrication = fab || "";
          results.push(rec);
          if (fab) note("fabrication", fab);
        }
        for (const t of batch) {
          const row = state.plan.find((p) => p.id === t.id);
          if (row) row.state = "done";
        }
        addChanged(changedFiles(list));
        emit({ changed: state.changed.slice() });
      }
      if (treeSignal.aborted) return finish(STAGES.STOPPED, "stopped by the user");

      setStage(STAGES.REVIEW, "the local model is reading the result");
      let verdict = null;
      try {
        verdict = await d.review?.({ goal: text, round, results, changed: state.changed.slice(), signal: treeSignal });
      } catch (e) {
        if (treeSignal.aborted) return finish(STAGES.STOPPED, "stopped by the user");
        verdict = { done: false, note: "review failed: " + clip((e && e.message) || e, 200) };
      }
      if (treeSignal.aborted) return finish(STAGES.STOPPED, "stopped by the user");
      if (verdict && verdict.note) note("review", verdict.note);
      if (verdict && verdict.done === true) {
        // ORCH-01: DONE always passes through verify first
        if (!(await verifyNow(round))) return finish(STAGES.FAILED, state.reason);
        return finish(STAGES.DONE, verdict.note || "the local model accepted the result");
      }

      let advice = { ok: false, service: "", points: [], failures: [], reason: "" };
      if (d.advise) {
        setStage(STAGES.ADVISE, "asking a web AI how to improve the code");
        try {
          const code = codeFromResults(results);
          const got = await d.advise({ goal: text, round, code, changed: state.changed.slice(), results, signal: treeSignal });
          if (got && typeof got === "object") advice = { ...advice, ...got };
        } catch (e) {
          if (treeSignal.aborted) return finish(STAGES.STOPPED, "stopped by the user");
          advice = { ok: false, service: "", points: [], failures: [{ service: "frontier", reason: clip((e && e.message) || e, 200) }], reason: "the advice call failed" };
        }
        for (const f of advice.failures || []) note("advice-failed", (f.service || "web AI") + ": " + (f.reason || "failed"));
        if (advice.reason === "stopped" || treeSignal.aborted) return finish(STAGES.STOPPED, "stopped by the user");
        if (advice.ok && (advice.points || []).length) note("advice", advice.service + " gave " + advice.points.length + " point(s)");
      }

      const points = Array.isArray(advice.points) ? advice.points.filter(Boolean) : [];
      // ORCH-04: "NOTHING TO CHANGE" is a finish line, not a reason to burn more rounds
      if (advice.ok && !points.length) {
        note("advice", advice.service + " had nothing to change");
        if (!(await verifyNow(round))) return finish(STAGES.FAILED, state.reason);
        return finish(STAGES.DONE, (advice.service || "the web AI") + " found nothing to change");
      }

      if (points.length) {
        state.advice = points.slice(0, MAX_ADVICE_POINTS);
        setStage(STAGES.APPLY, "applying " + points.length + " advice point(s)");
        try {
          // ORCH-09: whatever apply() says it touched goes into state.changed, so verify
          // and rollback cover the advice edits too
          const applied = await d.apply?.({ goal: text, round, points: state.advice.slice(), changed: state.changed.slice(), signal: treeSignal });
          addChanged(applied && (applied.files || applied.changed || applied.filesChanged));
        } catch (e) {
          note("apply-failed", clip((e && e.message) || e, 200));
        }
        emit({ changed: state.changed.slice() });
      }

      if (!(await verifyNow(round))) return finish(STAGES.FAILED, state.reason);

      lastAdvice = points.slice(0, MAX_ADVICE_POINTS);
      note("round", "round " + round + " done: " + state.changed.length + " file(s) changed");
    }

    return finish(STAGES.STOPPED, "round limit reached (" + limit + ") - press Continue to run more rounds");
  }

  function stop(reason) {
    try { own.abort(); } catch { /* ignore */ }
    if (state.status === "running") {
      state.reason = String(reason || "stopped by the user");
      emit({ stopped: true });
    }
  }

  return { run, stop, get state() { return { ...state, plan: state.plan.map((p) => ({ ...p })) }; }, get signal() { return treeSignal; } };
}

module.exports = {
  createOrchestrator, planBatches, parseAdvice, buildAdvicePrompt, adviseWithFrontier,
  askWithTimeout, findFabrication, evidenceFor, changedFiles, codeFromResults, normTask,
  asFiles, clip, clipBoth, fileKey, STAGES, DEFAULT_MAX_ROUNDS, MAX_ROUNDS_CAP, MAX_ADVICE_POINTS,
  MAX_CODE_CHARS, MAX_POINT_CHARS, MAX_PARALLEL,
};
