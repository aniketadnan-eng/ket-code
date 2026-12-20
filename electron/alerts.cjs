// KetCode V5 — alerts: a persisted scheduler. "Give me a notification of the exam I have
// in 5 minutes on my screen" must WORK, so alerts are real objects on disk, fire through
// the main process (on-screen overlay + Windows toast), survive restarts, and fire with a
// "missed" label if the app was closed when they came due. No yes/no dialogs anywhere.
const { readJson, writeJsonAtomic, uid, parseWhen, clamp } = require("./util.cjs");

const MAX_ALERTS = 500;

class AlertStore {
  constructor(dir, { now = () => Date.now(), settings = null } = {}) {
    this.file = path2(dir);
    this.now = now;
    this.settings = settings;
    this.data = this.load();
  }
  load() {
    const d = readJson(this.file, { alerts: [] });
    return { alerts: Array.isArray(d.alerts) ? d.alerts : [] };
  }
  persist() { writeJsonAtomic(this.file, this.data); }

  get(key) { return this.settings?.get()?.[key]; }
  leadMinutes() {
    const leads = (this.get("alerts")?.leadMinutes ?? [30, 10, 5, 0]).slice().sort((a, b) => b - a);
    return [...new Set(leads.map((n) => Math.round(Number(n))) )].filter((n) => Number.isFinite(n) && n >= 0);
  }

  /** Creates an alert. `when` accepts ISO strings, "in 5 minutes", "6:08 PM", "tomorrow at 9". */
  create({ title, when, at, body = "", source = "user", taskId = null } = {}) {
    const t = String(title ?? "").trim().slice(0, 120);
    if (!t) throw new Error("An alert needs a title.");
    let ts = Number.isFinite(at) ? at : parseWhen(when ?? at, new Date(this.now()));
    if (!Number.isFinite(ts)) throw new Error(`Cannot read the time "${when ?? at}" — try "in 10 minutes" or "6:08 PM".`);
    ts = Math.round(ts);
    const alert = {
      id: uid("al"), title: t, body: String(body ?? "").slice(0, 300), at: ts,
      source, taskId, createdAt: this.now(), status: "active",
      firedLeads: this.passedLeads(ts), nagCount: 0, lastNagAt: 0, snoozeUntil: null,
    };
    this.data.alerts.push(alert);
    if (this.data.alerts.length > MAX_ALERTS) {
      const done = this.data.alerts.filter((a) => a.status !== "active");
      this.data.alerts = [...done.slice(-(MAX_ALERTS - this.data.alerts.length)), ...this.data.alerts.filter((a) => a.status === "active")];
    }
    this.persist();
    return alert;
  }
  /** Lead times already reached at `due`: mark them fired so a late-created alert
   *  does not fire several stale leads together on its first tick. */
  passedLeads(due) {
    const now = this.now();
    return this.leadMinutes().filter((n) => n > 0 && now >= due - n * 60000).map(String);
  }
  list({ activeOnly = true } = {}) {
    const now = this.now();
    return this.data.alerts
      .filter((a) => (activeOnly ? a.status === "active" : true))
      .sort((a, b) => (a.snoozeUntil ?? a.at) - (b.snoozeUntil ?? a.at))
      .map((a) => ({ ...a, overdue: a.status === "active" && (a.snoozeUntil ?? a.at) < now - 60000 }));
  }
  pending() { return this.list({ activeOnly: true }); }
  cancel(id) { return this.setStatus(id, "cancelled"); }
  done(id) { return this.setStatus(id, "done"); }
  setStatus(id, status) {
    const a = this.data.alerts.find((x) => x.id === id);
    if (!a) return null;
    a.status = status;
    this.persist();
    return a;
  }
  snooze(id, min = 5) {
    const a = this.data.alerts.find((x) => x.id === id);
    if (!a) return null;
    const due = this.now() + clamp(Math.round(min) || 5, 1, 720) * 60000;
    a.snoozeUntil = due;
    a.firedLeads = this.passedLeads(due); // leads already reached re-fire relative to the new time
    a.nagCount = 0;
    this.persist();
    return a;
  }

  /**
   * Progresses time. Returns events for the main process to show:
   *   {kind:'lead', alert, lead}         — N minutes before (30/10/5/0 by default)
   *   {kind:'start', alert, snoozed}     — the moment it is due
   *   {kind:'missed', alert}             — came due while the app was closed / unanswered
   *   {kind:'nag', alert}                — overdue reminder (nagOverdue, every nagEveryMin, up to nagMax)
   * Idempotent: fired leads / misses are recorded so restarts never double-fire.
   */
  tick() {
    const now = this.now();
    const events = [];
    const cfg = this.get("alerts") ?? {};
    for (const a of this.data.alerts) {
      if (a.status !== "active") continue;
      const due = a.snoozeUntil ?? a.at;
      // lead-time alerts (relative to the effective due time)
      for (const lead of this.leadMinutes()) {
        const key = String(lead);
        if (a.firedLeads.includes(key)) continue;
        if (lead === 0) continue; // handled as 'start'
        if (now >= due - lead * 60000 && now < due) {
          a.firedLeads.push(key);
          events.push({ kind: "lead", alert: a, lead });
        }
      }
      if (now >= due) {
        if (!a.firedLeads.includes("0") && now < due + 120000) {
          a.firedLeads.push("0");
          events.push({ kind: "start", alert: a, snoozed: a.snoozeUntil != null, strict: cfg.strict !== false, fullscreen: cfg.fullscreen === true });
        } else if (!a.firedLeads.includes("missed")) {
          a.firedLeads.push("missed");
          events.push({ kind: "missed", alert: a });
        } else if ((cfg.nagOverdue ?? true) && a.nagCount < (cfg.nagMax ?? 3) && now - (a.lastNagAt || due) >= (cfg.nagEveryMin ?? 15) * 60000) {
          a.nagCount += 1;
          a.lastNagAt = now;
          events.push({ kind: "nag", alert: a });
        }
      }
    }
    if (events.length) this.persist();
    return events;
  }

  /** Nearest upcoming alert (for the Routine System card). */
  next() {
    const now = this.now();
    return this.data.alerts
      .filter((a) => a.status === "active" && (a.snoozeUntil ?? a.at) >= now)
      .sort((a, b) => (a.snoozeUntil ?? a.at) - (b.snoozeUntil ?? a.at))[0] ?? null;
  }
  /** All unanswered alerts that came due while offline (for the welcome-back card). */
  missedWhileAway(lastSeen) {
    const cutoff = lastSeen ?? 0;
    return this.data.alerts.filter((a) => a.status === "active" && a.at > cutoff && a.at <= this.now());
  }
}

// keep requires at the bottom for readability
const path = require("node:path");
const path2 = (dir) => path.join(dir, "alerts.json");

module.exports = { AlertStore };
