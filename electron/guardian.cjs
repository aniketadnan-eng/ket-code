// KetCode V5 — the Guardian: "when I'm away 30 minutes and my routine shows I have class,
// put the laptop to sleep." It watches system idle time, and when the rule matches it asks
// for a sleep with an on-screen countdown + Cancel. Only evaluates; power.cjs executes;
// the overlay (main process) shows the countdown. Tests run with POWER_DRY_RUN=1.
//
// Decision logic is a pure function (evaluate) so it is unit-testable without Electron.
const { minutesOfDay, dayKey } = require("./util.cjs");

/**
 * Pure decision. Inputs:
 *   idleSec        seconds since last user input
 *   settings.away  { enabled, idleMin, when: {classActive, classSoon, anythingToday, always}, soonMin }
 *   tasks          today's agenda [{id,title,startMin,endMin,durMin,category,done,priority}]
 *   nowMin         minutes since midnight (local)
 * Returns { action:'sleep'|null, reason, match }.
 */
function evaluate({ idleSec, settings, tasks = [], nowMin, nextTaskStartMin = null }) {
  const away = settings?.away ?? {};
  if (!away.enabled) return { action: null, reason: "away rule disabled" };
  const idleMin = (idleSec ?? 0) / 60;
  if (idleMin < (away.idleMin ?? 30)) return { action: null, reason: `idle ${Math.floor(idleMin)}m < ${away.idleMin ?? 30}m` };
  const when = away.when ?? {};
  const open = tasks.filter((t) => !t.done);
  if (when.always) return { action: "sleep", reason: `away ${Math.floor(idleMin)} min (always)`, match: "always" };
  if (when.anythingToday && open.length > 0) {
    return { action: "sleep", reason: `away ${Math.floor(idleMin)} min and ${open.length} task${open.length > 1 ? "s" : ""} left today`, match: "anythingToday" };
  }
  const inClass = open.some((t) => t.category === "class" && t.startMin != null && t.startMin <= nowMin && nowMin < (t.endMin ?? t.startMin + t.durMin));
  if (inClass && when.classActive) return { action: "sleep", reason: `away ${Math.floor(idleMin)} min during a class`, match: "classActive" };
  // class slots BLOCK sleep — the user is at class with their laptop
  if (inClass) return { action: null, reason: "in a class slot — no sleep" };
  if (when.classSoon && nextTaskStartMin != null && nextTaskStartMin > nowMin && nextTaskStartMin - nowMin <= (away.soonMin ?? 15)) {
    return { action: "sleep", reason: `away ${Math.floor(idleMin)} min and the next class starts in ${nextTaskStartMin - nowMin} min`, match: "classSoon" };
  }
  return { action: null, reason: "idle, but no routine match" };
}

/** Next task start (minutes-of-day) from the routine snapshot. */
function nextStartMin(snapshot) {
  return snapshot?.next?.taskId != null && snapshot.next.meta ? snapshot?.next?.startsInMin : null;
}

class Guardian {
  /**
   * deps: routine (RoutineStore), settings (Settings), getIdleSec (fn), requestSleep (async fn(reason)),
   * now (fn->Date), intervalMs, onEvent(kind, payload).
   */
  constructor(deps = {}) {
    this.routine = deps.routine;
    this.settings = deps.settings;
    this.getIdleSec = deps.getIdleSec ?? (() => 0);
    this.requestSleep = deps.requestSleep ?? (async () => {});
    this.now = deps.now ?? (() => new Date());
    this.intervalMs = deps.intervalMs ?? 30000;
    this.onEvent = deps.onEvent ?? (() => {});
    this.timer = null;
    this.lastTriggerIdle = -1;   // idle seconds at the last trigger; re-arm when the user returns (idle < 1 min)
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.check(), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
  }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
  check() {
    try {
      const now = this.now();
      const snap = this.routine.snapshot();
      const tasks = snap.agenda.map((a) => ({ ...a, endMin: a.endMin ?? (a.startMin != null ? a.startMin + a.durMin : null) }));
      const verdict = evaluate({
        idleSec: this.getIdleSec(),
        settings: this.settings.get(),
        tasks,
        nowMin: minutesOfDay(now),
        nextTaskStartMin: snap.next?.startsInMin ?? null,
      });
      if (verdict.action === "sleep") {
        if (this.lastTriggerIdle >= 0) return;   // already fired for this away period
        this.lastTriggerIdle = this.getIdleSec();
        this.onEvent("guardian-sleep", { reason: verdict.reason });
        Promise.resolve(this.requestSleep(verdict.reason)).catch(() => {});
      } else if (this.getIdleSec() < 60) {
        this.lastTriggerIdle = -1;               // user is back; re-arm
      }
    } catch (e) {
      this.onEvent("guardian-error", { error: String(e.message ?? e) });
    }
  }
  /** One-shot check for tests. */
  once() { this.check(); }
}

module.exports = { Guardian, evaluate, nextStartMin };
