// KetCode V5.14.10 — Task List state, pure and testable (no React, no DOM).
// Feeds from two real sources only:
//   1. the autonomous ledger  <project>/.ket/current-plan.json  (plan / steps / status)
//   2. live chat events       autonomous notes, sub-agents, task_plan tool results
export const STEP_STATUS = ["pending", "running", "verified", "paused", "failed"];

const GLYPH = { pending: "○", running: "◐", verified: "✓", paused: "⏸", failed: "✕" };
export const glyph = (s) => GLYPH[s] ?? "○";

export const TURN_PRESETS = [
  { label: "Unlimited (0)", ms: 0 },
  { label: "5 min", ms: 5 * 60000 },
  { label: "30 min", ms: 30 * 60000 },
  { label: "2 hours", ms: 120 * 60000 },
];
export const msToMinutes = (ms) => {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? Math.round(n / 60000) : 0;
};
export const minutesToMs = (min) => {
  const n = Number(min);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(86400000, Math.max(60000, Math.round(n) * 60000));
};

export function emptyState() {
  return { goal: "", status: "idle", planSource: "", steps: [], workers: [], note: "", at: 0 };
}

/** "Compaction complete: 45000 -> 30000 tokens (33.3% reduction)" -> { from, to, saved, pct }
 *  Anything else (a skipped compaction, a prune-only pass) returns null: no badge. */
export function parseCompaction(note) {
  const m = String(note ?? "").match(/(\d+)\s*->\s*(\d+)\s*tokens/i);
  if (!m) return null;
  const from = Number(m[1]), to = Number(m[2]);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from <= to) return null;
  return { from, to, saved: from - to, pct: Math.round(((from - to) / from) * 100) };
}

/** Running workers only (sub-agents + a live web_consult): the presence strip. */
export function workers(state) {
  return (state.workers ?? []).filter((w) => w.status === "running");
}

const LEDGER_STEP = { pending: "pending", in_progress: "running", verified: "verified", failed: "failed", paused: "paused" };
const PLAN_STEP = { pending: "pending", in_progress: "running", done: "verified", blocked: "failed" };

function normalizeStep(raw, i, phase) {
  const src = typeof raw === "string" ? { title: raw } : (raw && typeof raw === "object" ? raw : {});
  const status = LEDGER_STEP[src.status] ?? PLAN_STEP[src.status] ?? "pending";
  const files = (Array.isArray(src.files) ? src.files : []).map((f) => String(f)).filter(Boolean).slice(0, 12);
  return {
    id: String(src.id ?? `step${i + 1}`),
    title: String(src.description ?? src.title ?? `Step ${i + 1}`).slice(0, 220),
    status,
    phase: String(src.phase ?? phase ?? "execute"),
    note: String(src.error ?? src.note ?? "").slice(0, 300),
    files,
  };
}

/** Two steps with the same id would collide as React keys: the second one gets a suffix. */
function uniqueIds(steps) {
  const seen = new Set();
  return steps.map((s) => {
    let id = s.id, n = 2;
    while (seen.has(id)) { id = `${s.id}#${n}`; n += 1; }
    seen.add(id);
    return id === s.id ? s : { ...s, id };
  });
}

/** <project>/.ket/current-plan.json -> task state. Safe on null/garbage. */
export function fromLedger(ledger) {
  if (!ledger || typeof ledger !== "object" || !Array.isArray(ledger.steps)) return emptyState();
  const steps = uniqueIds(ledger.steps.map((s, i) => normalizeStep(s, i, "execute")));
  return {
    goal: String(ledger.goal ?? ""),
    status: String(ledger.status ?? "planning"),
    planSource: String(ledger.planSource ?? ""),
    steps,
    note: "",
    at: Date.parse(ledger.updatedAt ?? "") || 0,
  };
}

/** The chat's own task_plan tool result -> task state (chat turns, not autonomous runs). */
export function fromTaskPlan(items, goal = "") {
  if (!Array.isArray(items)) return emptyState();
  return {
    goal: String(goal ?? ""),
    status: "running",
    planSource: "chat",
    steps: uniqueIds(items.map((it, i) => normalizeStep(it, i, "execute"))),
    workers: [],
    note: "",
    at: Date.now(),
  };
}

/** One live chat event -> new state. Anything it does not understand is ignored. */
export function applyEvent(state, ev) {
  if (!ev || typeof ev !== "object") return state;
  let next = state;

  if (ev.autonomous && typeof ev.autonomous === "object") {
    const note = String(ev.autonomous.note ?? "");
    const goal = String(ev.autonomous.goal ?? state.goal ?? "");
    next = { ...state, goal, note, status: /pausing|paused/i.test(note) ? "paused" : "running" };
    const done = note.match(/step\s+(\S+)\s+verified/i);
    const failed = note.match(/step\s+(\S+)\s+FAILED/i);
    const attempt = note.match(/step\s+(\S+)\s+attempt/i);
    const finish = note.match(/^run\s+(complete|paused|partial|failed|aborted)/i);
    if (finish) next = { ...next, status: finish[1].toLowerCase() };
    if (done || failed || attempt) {
      const id = (done ?? failed ?? attempt)[1];
      const to = done ? "verified" : failed ? "failed" : "running";
      next = { ...next, steps: next.steps.map((s) => (s.id === id ? { ...s, status: to } : s)) };
    }
    return next;
  }

  if (ev.subagent && typeof ev.subagent === "object") {
    const a = ev.subagent;
    const id = `agent-${String(a.id ?? "")}`;
    const status = a.state === "done" ? "verified" : a.state === "failed" ? "failed" : "running";
    const row = { id, title: String(a.task ?? a.role ?? "sub-agent").slice(0, 200), status, phase: "workers", note: String(a.note ?? "").slice(0, 200), files: [] };
    const has = state.steps.some((s) => s.id === id);
    const steps = has ? state.steps.map((s) => (s.id === id ? { ...s, ...row } : s)) : [...state.steps, row];
    return { ...state, status: status === "running" ? "running" : state.status, steps: uniqueIds(steps) };
  }

  // the orchestrator's own loop: { stage, round, status, plan: [{id,title,state,files}] }
  if (ev.orchestrator && typeof ev.orchestrator === "object") {
    const o = ev.orchestrator;
    if (!Array.isArray(o.plan) || !o.plan.length) return o.status ? { ...state, status: o.status } : state;
    const steps = uniqueIds(o.plan.map((p, i) => {
      const st = p.state === "done" ? "verified" : p.state === "failed" ? "failed" : p.state === "running" ? "running" : "pending";
      return { id: String(p.id ?? `o${i + 1}`), title: String(p.title ?? `Step ${i + 1}`).slice(0, 220), status: st, phase: String(p.phase ?? "execute"), note: String(p.note ?? "").slice(0, 300), files: (Array.isArray(p.files) ? p.files : []).map(String).slice(0, 12) };
    }));
    const ost = String(o.status ?? "running");
    const status = ost === "done" ? "complete" : ost === "stopped" ? "stopped" : ost;
    return { ...state, goal: String(o.goal ?? state.goal ?? ""), status, steps, note: String(o.now ?? o.stage ?? ""), at: Date.now() };
  }

  // a running worker (sub-agent tool call or a live web_consult) shows in the presence strip
  if (ev.tool && (ev.tool.name === "web_consult" || ev.tool.name === "spawn_subagents")) {
    const id = `w-${ev.tool.name}-${String(ev.tool.id ?? "1")}`;
    const running = ev.tool.state === "running" || ev.tool.state === "asked";
    const label = ev.tool.name === "web_consult" ? "web AI" : "helpers";
    const prev = (state.workers ?? []).filter((w) => w.id !== id);
    const row = { id, title: label, status: running ? "running" : ev.tool.state === "done" && ev.tool.result && ev.tool.result.ok === false ? "failed" : "verified" };
    return { ...state, workers: [...prev, row] };
  }

  // task_plan tool: set / update / complete / clear (Engine v2 returns `tasks`, older gateway `items`)
  if (ev.tool && ev.tool.name === "task_plan") {
    if (ev.tool.state === "running" || ev.tool.state === "asked") return state;
    const a = ev.tool.args ?? {};
    const r = ev.tool.result && typeof ev.tool.result === "object" ? ev.tool.result : {};
    const action = String(a.action ?? r.action ?? "").toLowerCase();
    const list = Array.isArray(r.tasks) ? r.tasks
      : Array.isArray(r.items) ? r.items
        : Array.isArray(a.tasks) ? a.tasks
          : Array.isArray(a.items) ? a.items : [];
    if (action === "set" || (!action && list.length)) {
      if (!list.length) return state;
      const plan = fromTaskPlan(list, state.goal);
      return { ...plan, note: state.note, at: state.at, workers: state.workers ?? [] };
    }
    if (action === "update") {
      const id = String(a.id ?? r.id ?? "");
      const title = String(a.title ?? r.title ?? "");
      const rawStatus = String(a.status ?? r.status ?? "");
      const nextStatus = rawStatus ? (LEDGER_STEP[rawStatus] ?? PLAN_STEP[rawStatus] ?? rawStatus) : null;
      const note = String(a.note ?? r.note ?? "").slice(0, 300);
      let found = false;
      const steps = state.steps.map((s) => {
        if ((id && s.id === id) || (!id && title && s.title === title)) {
          found = true;
          return { ...s, ...(nextStatus ? { status: nextStatus } : {}), ...(note ? { note } : {}) };
        }
        return s;
      });
      const next = !found && (id || title)
        ? [...steps, normalizeStep({ id: id || `step${steps.length + 1}`, title: title || id, status: rawStatus || "pending" }, steps.length, "execute")]
        : steps;
      return { ...state, status: "running", steps: uniqueIds(next), at: Date.now() };
    }
    if (action === "complete") {
      return {
        ...state,
        status: "complete",
        steps: state.steps.map((s) => (s.status === "failed" ? s : { ...s, status: "verified" })),
        at: Date.now(),
      };
    }
    if (action === "clear") return { ...emptyState(), workers: state.workers ?? [] };
    return state;
  }

  return state;
}

/** Counts the header and the progress bar use. */
export function progress(state) {
  const total = state.steps.length;
  const verified = state.steps.filter((s) => s.status === "verified").length;
  const failed = state.steps.filter((s) => s.status === "failed").length;
  const running = state.steps.filter((s) => s.status === "running").length;
  return { total, verified, failed, running, pct: total ? Math.round((verified / total) * 100) : 0, label: `${verified} / ${total}` };
}

/** Steps grouped by phase, in a stable order: plan, execute, verify, workers, then anything else. */
export function groups(state) {
  const order = ["plan", "execute", "verify", "workers"];
  const map = new Map();
  for (const s of state.steps) {
    const k = s.phase || "execute";
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(s);
  }
  return [...map.keys()]
    .sort((a, b) => {
      const ia = order.indexOf(a), ib = order.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    })
    .map((phase) => ({ phase, steps: map.get(phase) }));
}

/** The headline state shown as a badge. */
export function statusLabel(state) {
  const s = String(state.status ?? "idle");
  if (s === "complete") return "Verified";
  if (s === "paused") return "Paused";
  if (s === "failed") return "Failed";
  if (s === "partial") return "Partly done";
  if (s === "aborted" || s === "stopped") return "Stopped";
  if (s === "idle") return "Idle";
  if (s === "running" || s === "planning") return "Running";
  return "Running";
}

export function canResume(state) { return state.status === "paused" || state.status === "partial"; }
export function isEmpty(state) { return !state.steps.length && !state.goal && !(state.workers ?? []).length; }

/** A "big" task shows the live checklist; small / one-step tasks stay minimal and hidden. */
export function isBig(state) {
  if (!state || typeof state !== "object") return false;
  const steps = state.steps?.length ?? 0;
  const workers = state.workers?.length ?? 0;
  return steps >= 2 || workers > 0;
}

/** One gate for the docked card and the old orchestrator strip: the card shows (and the
 *  strip hides) only in Chat mode, when the user wants tasks, and only for a big task.
 *  Both must use this so a plan can never be hidden in every mode. */
export function shouldShowCard(state, { showTasks = false, inChat = false } = {}) {
  return Boolean(inChat) && Boolean(showTasks) && isBig(state) && !isEmpty(state);
}

/** A turn ended: no worker is running any more. */
export function settleWorkers(state) {
  const list = state.workers ?? [];
  if (!list.some((w) => w.status === "running")) return state;
  return { ...state, workers: list.map((w) => (w.status === "running" ? { ...w, status: "verified" } : w)) };
}

/** The 5 s ledger poll: adopt the file only when it is NEWER than what the card shows, and
 *  keep the live worker strip. A card that is ahead (a paused card, a fresh chat plan) stays. */
export function hydrate(prev, ledger) {
  const led = fromLedger(ledger);
  if (isEmpty(led)) return prev;
  if (prev && prev.steps.length && Number(prev.at || 0) >= Number(led.at || 0)) return prev;
  const same = prev && prev.goal === led.goal && prev.status === led.status
    && prev.steps.length === led.steps.length
    && prev.steps.every((s, i) => s.id === led.steps[i].id && s.status === led.steps[i].status && s.title === led.steps[i].title);
  if (same) return prev;
  return { ...led, workers: prev?.workers ?? [], note: prev?.note || "" };
}
