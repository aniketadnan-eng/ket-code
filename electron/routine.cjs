// KetCode V5 — Routine engine v2. Deterministic, local, no AI. AI only ever *proposes*.
//
// Rules live in ONE editable config (routine-config.json, with a rules-version stamp):
//   xpForLevel(level) = 100 + 25*level; ranks E(1)/D(10)/C(20)/B(35)/A(50)/S(70);
//   streak: a day counts when earned >= half the planned XP; demerits only when switched on.
// Data model:
//   tasks    {id,title,date,startMin,durMin,xp,category,priority,done,doneAt,partial,templateId}
//   template weekly recurring slots {id,day(0=Sun),startMin,durMin,title,xp,category,priority}
//   ledger   append-only XP entries {date,amount,why,ts,taskId?,sample?}
//   fired    dedupe keys for routine alerts;  nags {taskId:{count,lastAt}}
// All dates are LOCAL day keys (the V4 engine used UTC dates, which broke "today" in the morning).
const fs = require("node:fs");
const path = require("node:path");
const { readJson, writeJsonAtomic, dayKey, fromDayKey, minutesOfDay, fmtClock, parseClock, parseWhen, uid, clamp } = require("./util.cjs");

const DAY_ABBR = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const WEEK_ORDER = [6, 0, 1, 2, 3, 4, 5]; // Saturday -> Friday
const CATEGORIES = ["class", "study", "workout", "review", "exam", "break", "other"];

const RANK_ORDER = ["E", "D", "C", "B", "A", "S"];
const DEFAULT_CONFIG = {
  version: 5, // rules-version stamp
  xpForLevelBase: 100,
  xpForLevelPer: 25,
  ranks: [["E", 1], ["D", 10], ["C", 20], ["B", 35], ["A", 50], ["S", 70]],
  rankTable: {
    E: { levels: 5,  xpPerLevel: 280, penaltyMult: 1.6, testDays: 14 },
    D: { levels: 10, xpPerLevel: 300, penaltyMult: 2,   testDays: 28 },
    C: { levels: 15, xpPerLevel: 300, penaltyMult: 2.5, testDays: 28 },
    B: { levels: 20, xpPerLevel: 300, penaltyMult: 3,   testDays: 28 },
    A: { levels: 25, xpPerLevel: 360, penaltyMult: 4,   testDays: 28 },
    S: { levels: 30, xpPerLevel: 500, penaltyMult: 5,   testDays: 28 },
  },
  passPct: 0.8,
  rankId: "E",
  rankSince: null,
  demerits: { class: -10, study: -15, workout: -20, review: -25, exam: -30, break: 0, other: -5 },
  demeritsEnabled: true,
  streakRule: "earned >= half planned XP",
  defaultXp: { class: 20, study: 30, workout: 40, review: 50, exam: 60, break: 5, other: 10 },
  claimTable: {
    healthy: { pct: 0.2, penalty: false },
    obligation: { pct: 0.3, penalty: false },
    late: { pct: 0.5, penalty: false },
    none: { pct: 0, penalty: true },
  },
};

function validConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return { ...DEFAULT_CONFIG };
  const out = { ...DEFAULT_CONFIG, ...cfg };
  out.xpForLevelBase = clamp(Number(out.xpForLevelBase) || 100, 1, 100000);
  out.xpForLevelPer = clamp(Number(out.xpForLevelPer) || 0, 0, 10000);
  out.ranks = Array.isArray(out.ranks) && out.ranks.length
    ? out.ranks.filter((r) => Array.isArray(r) && typeof r[0] === "string" && Number.isFinite(Number(r[1]))).map((r) => [String(r[0]).slice(0, 3), Number(r[1])])
    : DEFAULT_CONFIG.ranks;
  out.demeritsEnabled = out.demeritsEnabled === true;
  out.rankTable = (out.rankTable && typeof out.rankTable === "object") ? { ...DEFAULT_CONFIG.rankTable, ...out.rankTable } : DEFAULT_CONFIG.rankTable;
  out.passPct = clamp(Number(out.passPct) || 0.8, 0.01, 1);
  out.rankId = RANK_ORDER.includes(out.rankId) ? out.rankId : "E";
  out.rankSince = out.rankSince != null && Number.isFinite(Number(out.rankSince)) ? Number(out.rankSince) : null;
  out.defaultXp = { ...DEFAULT_CONFIG.defaultXp, ...(out.defaultXp && typeof out.defaultXp === "object" ? out.defaultXp : {}) };
  const rawClaim = out.claimTable && typeof out.claimTable === "object" ? out.claimTable : {};
  const mergedClaim = {};
  for (const [k, def] of Object.entries(DEFAULT_CONFIG.claimTable)) {
    const ov = rawClaim[k] && typeof rawClaim[k] === "object" ? rawClaim[k] : {};
    mergedClaim[k] = { ...def, ...ov };
  }
  out.claimTable = mergedClaim;
  return out;
}
function loadConfig(dir) {
  const file = path.join(dir, "routine-config.json");
  const raw = readJson(file, null);
  const cfg = validConfig(raw);
  if (raw && typeof raw === "object") {
    const ver = Number(raw.version) || 0;
    if (ver < 4) cfg.demeritsEnabled = true;
    if (ver < 5) {
      cfg.rankId = "E";
      cfg.rankSince = Date.now();
      cfg.version = DEFAULT_CONFIG.version;
    }
  }
  try { fs.writeFileSync(file, JSON.stringify(cfg, null, 2), "utf8"); } catch { /* read-only profile */ }
  return cfg;
}
function xpForLevel(cfg, level) { return cfg.xpForLevelBase + cfg.xpForLevelPer * level; }
function levelInfo(cfg, totalXp) {
  let level = 1, remaining = Math.max(0, totalXp);
  while (remaining >= xpForLevel(cfg, level) && level < 9999) { remaining -= xpForLevel(cfg, level); level += 1; }
  return { level, xpIntoLevel: remaining, xpForNext: xpForLevel(cfg, level) };
}
function rankFor(cfg, level) {
  let r = cfg.ranks[0]?.[0] ?? "E";
  for (const [k, min] of cfg.ranks) if (level >= min) r = k;
  return r;
}
function rankProgress(cfg, ledger) {
  const rankId = cfg.rankTable?.[cfg.rankId] ? cfg.rankId : "E";
  const tier = cfg.rankTable[rankId];
  const cap = tier.levels * tier.xpPerLevel;
  const entries = cfg.rankSince == null ? (ledger || []) : (ledger || []).filter((e) => (e.ts ?? 0) >= cfg.rankSince);
  let progress = 0;
  for (const e of entries) {
    if (e.amount > 0) {
      progress = Math.min(cap, progress + e.amount);
    } else if (e.amount < 0) {
      const floor = Math.floor((progress >= cap ? cap - 1 : progress) / tier.xpPerLevel) * tier.xpPerLevel;
      progress = Math.max(floor, progress + e.amount);
    }
  }
  const level = Math.min(Math.floor(progress / tier.xpPerLevel), tier.levels);
  const locked = progress >= cap && rankId !== "S";
  const xpIntoLevel = progress >= cap ? tier.xpPerLevel : progress - level * tier.xpPerLevel;
  return { rankId, level, progress, cap, xpIntoLevel, xpForNext: tier.xpPerLevel, locked, tier };
}
function rankTest(cfg, tasks, today) {
  const rankId = cfg.rankTable?.[cfg.rankId] ? cfg.rankId : "E";
  const tier = cfg.rankTable[rankId];
  const windowDays = tier.testDays;
  const minDate = addDays(today, -windowDays);
  const sinceDate = cfg.rankSince != null ? dayKey(new Date(cfg.rankSince)) : null;
  const startDate = sinceDate && sinceDate > minDate ? sinceDate : minDate;
  const inWindow = (tasks || []).filter((t) => t.date >= startDate && t.date < today && t.category !== "break" && t.category !== "class");
  const planned = inWindow.length;
  const done = inWindow.filter((t) => !!t.done).length;
  const pct = planned > 0 ? done / planned : 0;
  const needed = cfg.passPct ?? 0.8;
  const passed = planned > 0 && pct >= needed;
  return { pct, needed, planned, done, windowDays, passed };
}
const addDays = (key, n) => { const d = fromDayKey(key); d.setDate(d.getDate() + n); return dayKey(d); };

class RoutineStore {
  constructor(dir, { now = () => new Date() } = {}) {
    this.dir = dir;
    this.file = path.join(dir, "routine.json");
    this.cfgFile = path.join(dir, "routine-config.json");
    this.now = now;
    this.cfg = loadConfig(dir);
    const raw = readJson(this.file, null);
    if (raw && Array.isArray(raw.tasks)) { this.data = this.migrate(raw); }
    else { this.data = this.seed(); }
    // one-time upgrade to seedVersion 3: replace the old fabricated sample week with the
    // user's real timetable, keeping any genuine completions/XP they already recorded
    if ((this.data.seedVersion ?? 0) < 3) {
      const keepDone = (this.data.tasks ?? []).filter((t) => t.done || t.failed);
      const keepLedger = (this.data.ledger ?? []).filter((e) => !e.sample);
      const fresh = this.seed();
      fresh.tasks = keepDone;
      fresh.ledger = keepLedger;
      fresh.history = (this.data.history && Object.keys(this.data.history).length) ? this.data.history : {};
      fresh.proposal = this.data.proposal ?? null;
      this.data = fresh;
    }
    this.materializeDay(dayKey(this.now()));
    this.materializeDay(addDays(dayKey(this.now()), 1));
    this.save();
  }
  save() { writeJsonAtomic(this.file, this.data); }
  migrate(old) {
    const d = {
      version: old.version ?? 2, sample: old.sample !== false, tasks: old.tasks, template: [],
      ledger: old.ledger ?? [], history: old.history ?? {}, proposal: old.proposal ?? null,
      fired: old.fired ?? {}, nags: old.nags ?? {}, seedVersion: old.seedVersion ?? 0, extensions: old.extensions ?? {},
    };
    // V4 "week strip" {day:'SAT',time,title} -> recurring template slots
    const wk = Array.isArray(old.week) ? old.week : [];
    const cat = (title) => (/mat|cse|proof|practice|induction/i.test(title) ? "study" : /review/i.test(title) ? "review" : /eng|lecture|class/i.test(title) ? "class" : /upper|gym|workout|push/i.test(title) ? "workout" : "other");
    const pri = (title) => (/review/i.test(title) ? 1 : /mat|cse|exam/i.test(title) ? 3 : 2);
    wk.forEach((w, i) => {
      const day = DAY_ABBR.indexOf(String(w.day ?? "").toUpperCase().slice(0, 3));
      const startMin = parseClock(w.time);
      if (day < 0 || startMin == null) return;
      const c = cat(w.title);
      d.template.push({ id: `t${i + 1}`, day, startMin, durMin: 60, title: String(w.title), xp: DEFAULT_CONFIG.defaultXp[c], category: c, priority: pri(w.title) });
    });
    if (Array.isArray(old.template) && old.template.length) d.template = old.template;
    for (const t of d.tasks) { t.priority ??= pri(t.title); t.partial ??= 0; t.doneAt ??= t.done ? Date.now() : null; t.templateId ??= null; }
    return d;
  }
  /** First run: the user's REAL timetable (North South University, Fall 2026) — classes,
   *  workout rotations and the two study rows, exactly as they provided it. */
  seed() {
    const now = this.now(), today = dayKey(now);
    const mk = (day, startMin, durMin, xp, title, category, sub = "", priority = 2) => ({ id: uid("t"), day, startMin, durMin, xp, title, sub, category, priority, seedVersion: 3 });
    const template = [
      // classes (90 min)
      mk(1, 580, 90, 20, "ENG111", "class", "Sec 14 • MNK NAC515", 3), // Mon 09:40
      mk(3, 580, 90, 20, "ENG111", "class", "Sec 14 • MNK NAC515", 3), // Wed
      mk(6, 680, 90, 20, "MAT125", "class", "Sec 17 • AMK NAC508", 3), // Sat 11:20
      mk(4, 680, 90, 20, "MAT125", "class", "Sec 17 • AMK NAC508", 3), // Thu
      mk(0, 780, 90, 20, "CSE173", "class", "Sec 6 • MLE SAC210", 3),  // Sun 13:00
      mk(2, 780, 90, 20, "CSE173", "class", "Sec 6 • MLE SAC210", 3),  // Tue
      // workout rotation 4:30–5:00 PM (Mon, Tue, Thu, Sat)
      mk(6, 990, 30, 40, "Lower B + Core B", "workout", "Reverse lunges + bridges • calf raises + hanging knee raises • side planks", 2),
      mk(1, 990, 30, 40, "Upper A", "workout", "Push-ups + pull-ups • pike push-ups + backpack rows", 2),
      mk(2, 990, 30, 40, "Lower A + Core A", "workout", "Squats + backpack RDLs • calf raises + crunches • hollow body holds", 2),
      mk(4, 990, 30, 40, "Upper B", "workout", "Push-ups + close-grip push-ups • chin-ups + backpack rows • backpack curls", 2),
      // home study — after workout, 60–90 min
      mk(6, 1035, 75, 30, "MAT125 problems", "study", "8–10 problems", 2),
      mk(0, 1035, 75, 30, "CSE173 problems", "study", "Redo examples", 2),
      mk(1, 1035, 75, 30, "MAT125 problems", "study", "8–10 problems", 2),
      mk(2, 1035, 75, 30, "CSE173 problems", "study", "Redo examples", 2),
      mk(3, 1035, 75, 30, "CSE173 problems", "study", "Redo examples", 2),
      mk(4, 1035, 75, 30, "MAT125 problems", "study", "8–10 problems", 2),
      mk(5, 1035, 120, 50, "Weekly Review", "review", "2–3 hours + meal prep", 1),
      // evening study — after dinner
      mk(6, 1200, 60, 30, "MAT125", "study", "60 min", 2),
      mk(0, 1200, 60, 30, "CSE173", "study", "60 min", 2),
      mk(0, 1260, 30, 15, "ENG111", "study", "30 min", 2),
      mk(1, 1200, 90, 45, "CSE173", "study", "90 min", 2),
      mk(2, 1200, 60, 30, "MAT125", "study", "60 min", 2),
      mk(3, 1200, 60, 30, "MAT125", "study", "60 min", 2),
      mk(3, 1260, 30, 15, "ENG111", "study", "30 min", 2),
      mk(4, 1200, 90, 45, "CSE173", "study", "90 min", 2),
    ];
    return {
      version: 3, sample: false, seedVersion: 3, tasks: [], template, history: {}, proposal: null, fired: {}, nags: {}, extensions: {}, ledger: [],
    };
  }
  /** The first real action makes the data the user's: fabricated sample XP and history are dropped. */
  endSample() {
    if (!this.data.sample) return;
    this.data.sample = false;
    this.data.ledger = this.data.ledger.filter((e) => !e.sample);
    this.data.history = {};
    this.save();
  }
  /** Removes everything sample-flagged (tasks + template slots) and ends sample mode. */
  clearSample() {
    this.data.tasks = this.data.tasks.filter((t) => !t.sample);
    this.data.template = (this.data.template ?? []).filter((s) => !s.sample);
    this.data.ledger = this.data.ledger.filter((e) => !e.sample);
    this.data.history = {};
    this.data.sample = false;
    this.save();
    return { ok: true };
  }
  /** "Not yet / +15 minutes": extends a task's effective end without touching its history. */
  extendTask(id, min = 15) {
    const t = this.data.tasks.find((x) => x.id === id);
    if (!t) return { ok: false, error: "no such task" };
    this.data.extensions ??= {};
    this.data.extensions[id] = (this.data.extensions[id] ?? 0) + clamp(Math.round(min) || 15, 5, 240);
    delete this.data.nags[id];
    this.save();
    return { ok: true, extraMin: this.data.extensions[id] };
  }
  /** Explicit "failed": no XP, no more nagging, kept in history. Terminal — done OR
   *  already-failed tasks cannot be failed again (a re-fail would re-penalize). */
  failTask(id, opts) {
    const reason = (opts && opts.reason) || 'user marked failed';
    const t = this.data.tasks.find((x) => x.id === id);
    if (!t || t.done || t.failed) return { ok: false };
    t.failed = true; t.doneAt = this.now().getTime();
    delete this.data.nags[id];
    // V5.14 fix: demerits are OFF by default ("gentle default", Settings → Routine) —
    // failing stops the nagging and awards no XP change unless demerits are switched on.
    let penalty = 0;
    if (this.cfg.demeritsEnabled === true) {
      const { xpIntoLevel, tier } = rankProgress(this.cfg, this.data.ledger);
      const rawPenalty = Math.min(Math.round(t.xp * tier.penaltyMult), xpIntoLevel);
      penalty = rawPenalty > 0 ? -rawPenalty : 0;
      if (penalty < 0) {
        this.data.ledger.push({ date: dayKey(this.now()), amount: penalty, why: 'FAILED: ' + t.title + ' (' + reason + ') - ' + penalty + ' XP', ts: this.now().getTime(), taskId: t.id });
      }
    }
    this.endSample();
    this.save();
    return { ok: true, penalty };
  }

  // ---- config (Settings > Routine, "Reset to defaults") ----
  getConfig() { return this.cfg; }
  setConfig(patch) {
    this.cfg = validConfig({ ...this.cfg, ...patch, version: DEFAULT_CONFIG.version });
    writeJsonAtomic(this.cfgFile, this.cfg);
    return this.cfg;
  }
  resetConfig() { return this.setConfig(DEFAULT_CONFIG); }

  // ---- tasks ----
  nextId() { return this.data.tasks.reduce((m, t) => Math.max(m, Number(t.id) || 0), 0) + 1; }
  tasksOn(key) { return this.data.tasks.filter((t) => t.date === key).sort((a, b) => (a.startMin ?? 9999) - (b.startMin ?? 9999) || (a.id > b.id ? 1 : -1)); }
  /** Creates today's (and tomorrow's) tasks from the weekly template. Idempotent. */
  materializeDay(key) {
    const day = fromDayKey(key).getDay();
    let changed = false;
    for (const slot of this.data.template ?? []) {
      if (slot.day !== day) continue;
      if (this.data.tasks.some((t) => t.date === key && (t.templateId === slot.id || (t.title === slot.title && t.startMin === slot.startMin)))) continue;
      this.data.tasks.push({ id: this.nextId(), title: slot.title, date: key, startMin: slot.startMin, durMin: slot.durMin, xp: slot.xp, category: slot.category, priority: slot.priority ?? 2, done: false, doneAt: null, partial: 0, templateId: slot.id, sub: slot.sub ?? "" });
      changed = true;
    }
    return changed;
  }
  addTask(input = {}) {
    const title = String(input.title ?? "").trim().slice(0, 120);
    if (!title) throw new Error("A task needs a title.");
    const now = this.now();
    let date = dayKey(now);
    if (input.date) {
      const d = parseWhen(String(input.date), now);
      date = d ? dayKey(new Date(d)) : (/^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : date);
    }
    const startMin = input.time != null && String(input.time).trim() !== "" ? parseClock(input.time) : (Number.isFinite(Number(input.startMin)) ? Number(input.startMin) : null);
    const category = CATEGORIES.includes(input.category) ? input.category : "other";
    const task = {
      id: this.nextId(), title, date,
      startMin, durMin: clamp(Number(input.duration_min ?? input.durMin) || 50, 5, 480),
      xp: clamp(Math.round(Number(input.xp) || this.cfg.defaultXp[category] || 10), 1, 1000),
      category, priority: clamp(Math.round(Number(input.priority) || 2), 1, 3),
      done: false, doneAt: null, partial: 0, templateId: null,
    };
    this.data.tasks.push(task);
    if (input.repeat_weekly && startMin != null) {
      this.data.template.push({ id: uid("t"), day: fromDayKey(date).getDay(), startMin, durMin: task.durMin, title, xp: task.xp, category, priority: task.priority });
    }
    this.endSample();
    this.save();
    return task;
  }
  updateTask(id, patch = {}) {
    const t = this.data.tasks.find((x) => x.id === id);
    if (!t) return null;
    if (patch.title != null) t.title = String(patch.title).trim().slice(0, 120) || t.title;
    if (patch.time !== undefined) t.startMin = patch.time === null || patch.time === "" ? null : parseClock(patch.time);
    if (patch.startMin !== undefined) t.startMin = patch.startMin === null ? null : Number(patch.startMin);
    if (patch.date) t.date = /^\d{4}-\d{2}-\d{2}$/.test(patch.date) ? patch.date : t.date;
    if (patch.duration_min != null || patch.durMin != null) t.durMin = clamp(Number(patch.duration_min ?? patch.durMin) || t.durMin, 5, 480);
    if (patch.xp != null) t.xp = clamp(Math.round(Number(patch.xp)) || t.xp, 1, 1000);
    if (patch.category && CATEGORIES.includes(patch.category)) t.category = patch.category;
    if (patch.priority != null) t.priority = clamp(Math.round(Number(patch.priority)) || t.priority, 1, 3);
    this.endSample();
    this.save();
    return t;
  }
  deleteTask(id) {
    const n = this.data.tasks.length;
    this.data.tasks = this.data.tasks.filter((t) => t.id !== id);
    delete this.data.nags[id];
    if (this.data.tasks.length !== n) { this.endSample(); this.save(); return true; }
    return false;
  }
  /** Removes a weekly template slot and today's/future un-done tasks it materialised. */
  deleteTemplate(id) {
    this.data.template = (this.data.template ?? []).filter((s) => s.id !== id);
    let removed = 0;
    const today = dayKey(this.now());
    this.data.tasks = this.data.tasks.filter((t) => {
      if (t.templateId === id && !t.done && t.date >= today) { removed += 1; return false; }
      return true;
    });
    this.endSample();
    this.save();
    return { ok: true, removed };
  }
  /** Marks a task done. `partial` in (0,1] scales the XP proportionally and the calculation is logged. */
  doneTask(id, { partial = 1 } = {}) {
    const t = this.data.tasks.find((x) => x.id === id);
    if (!t || t.done) return { ok: false, error: t ? "already done" : "no such task" };
    if (t.failed) return { ok: false, error: "failed - use a claim" };
    partial = clamp(Number(partial) || 1, 0.1, 1);
    const amount = Math.max(1, Math.round(t.xp * partial));
    t.done = true; t.doneAt = this.now().getTime(); t.partial = partial;
    const calc = partial < 1 ? `${Math.round(partial * 100)}% of ${t.xp}` : "full completion";
    this.data.ledger.push({ date: dayKey(this.now()), amount, why: `done: ${t.title} (+${amount} XP, ${calc})`, ts: t.doneAt, taskId: t.id });
    delete this.data.nags[id];
    this.endSample();
    this.save();
    return { ok: true, amount, taskId: id };
  }
  /** Applies a validated routine claim (healthy/obligation/late). Server-side re-validation. */
  claimTask(id, category) {
    const t = this.data.tasks.find((x) => x.id === id);
    if (!t) return { ok: false, error: "no such task" };
    if (t.done) return { ok: false, error: "already done" };
    if (t.claim) return { ok: false, error: "already claimed" };
    if (t.category === "class" || t.category === "break" || t.kind === "class" || t.kind === "break") {
      return { ok: false, error: "class and break tasks cannot be claimed" };
    }
    const today = dayKey(this.now());
    const yesterday = addDays(today, -1);
    if (t.date !== today && t.date !== yesterday) {
      return { ok: false, error: "only today or yesterday tasks can be claimed" };
    }
    const nowDate = this.now();
    const nowMin = nowDate.getHours() * 60 + nowDate.getMinutes();
    if (t.date === today && t.startMin != null && t.startMin > nowMin) {
      return { ok: false, error: "quest has not started yet" };
    }
    const table = this.cfg.claimTable || DEFAULT_CONFIG.claimTable;
    const rule = Object.prototype.hasOwnProperty.call(table, category) ? table[category] : null;
    if (!rule || !(Number(rule.pct) > 0)) {
      return { ok: false, error: "invalid or non-payable claim category" };
    }
    const pct = Number(rule.pct);
    const nowTs = this.now().getTime();
    let refunded = 0;
    if (t.failed) {
      const alreadyRefunded = this.data.ledger.some((e) => e.taskId === id && e.refund === true);
      if (!alreadyRefunded) {
        const failedEntry = this.data.ledger.find((e) => e.taskId === id && typeof e.why === "string" && e.why.startsWith("FAILED:"));
        if (failedEntry && failedEntry.amount < 0) {
          refunded = Math.abs(failedEntry.amount);
          this.data.ledger.push({
            date: today,
            amount: refunded,
            why: `REFUND: ${t.title} (claim ${category})`,
            ts: nowTs,
            taskId: t.id,
            refund: true,
          });
        }
      }
      t.failed = false;
    }
    const amount = Math.max(1, Math.round(t.xp * pct));
    t.done = true;
    t.partial = pct;
    t.doneAt = nowTs;
    t.claim = { category, at: nowTs };
    this.data.ledger.push({
      date: today,
      amount,
      why: `claim ${category}: ${t.title} (+${amount} XP, ${Math.round(pct * 100)}% of ${t.xp})`,
      ts: nowTs,
      taskId: t.id,
    });
    delete this.data.nags[id];
    this.endSample();
    this.save();
    return { ok: true, amount, refunded, taskId: id };
  }
  undoDone(id) {
    const t = this.data.tasks.find((x) => x.id === id);
    if (!t || !t.done) return { ok: false };
    const before = this.data.ledger.length;
    this.data.ledger = this.data.ledger.filter((e) => !(e.taskId === id && e.why?.startsWith("done:")));
    const removed = before - this.data.ledger.length;
    t.done = false; t.doneAt = null; t.partial = 0;
    this.save();
    return { ok: true, removed };
  }
  /** Overdue or exam/deadline first, then priority, then XP, then earliest. */
  mostImportant(tasks, nowMin) {
    const open = tasks.filter((t) => !t.done && !t.failed);
    if (!open.length) return null;
    const overdue = (t) => t.startMin != null && t.startMin + t.durMin < nowMin;
    const inSlot = (t) => t.startMin != null && t.startMin <= nowMin && nowMin < t.startMin + t.durMin;
    return open.slice().sort((a, b) =>
      (Number(overdue(b)) - Number(overdue(a))) ||
      (Number(b.category === "exam") - Number(a.category === "exam")) ||
      (Number(inSlot(b)) - Number(inSlot(a))) ||
      (b.priority - a.priority) || (b.xp - a.xp) || ((a.startMin ?? 9999) - (b.startMin ?? 9999)))[0];
  }
  totalXp() { return this.data.ledger.reduce((s, e) => s + e.amount, 0); }
  dayStats(key) {
    const tasks = this.data.tasks.filter((t) => t.date === key);
    return {
      planned: tasks.length,
      completed: tasks.filter((t) => t.done).length,
      plannedXp: tasks.reduce((s, t) => s + t.xp, 0),
      earnedXp: this.data.ledger.filter((e) => e.date === key && e.amount > 0 && e.refund !== true).reduce((s, e) => s + e.amount, 0),
    };
  }
  streak() {
    let streak = 0;
    const today = dayKey(this.now());
    for (let i = 0; i < 365; i += 1) {
      const key = addDays(today, -i), s = this.dayStats(key);
      if (i > 0 && s.planned === 0) break;          // a day without tasks ends the streak (except today)
      if (s.planned > 0 && s.earnedXp >= s.plannedXp / 2) streak += 1;
      else if (i > 0) break;
    }
    return streak;
  }

  snapshot() {
    let cfg = this.cfg;
    const now = this.now(), today = dayKey(now), nowMin = minutesOfDay(now);
    let rp = rankProgress(cfg, this.data.ledger);
    const rt = rankTest(cfg, this.data.tasks, today);
    if (rp.locked && rt.passed) {
      const idx = RANK_ORDER.indexOf(rp.rankId);
      if (idx >= 0 && idx < RANK_ORDER.length - 1) {
        const nextRank = RANK_ORDER[idx + 1];
        this.cfg = validConfig({ ...cfg, rankId: nextRank, rankSince: now.getTime(), version: DEFAULT_CONFIG.version });
        writeJsonAtomic(this.cfgFile, this.cfg);
        console.log(`[routine] Rank up: ${rp.rankId} -> ${nextRank}`);
        cfg = this.cfg;
        rp = rankProgress(cfg, this.data.ledger);
      }
    }
    const { rankId: rank, level, progress: rankXp, xpIntoLevel, xpForNext, locked } = rp;
    const tasks = this.tasksOn(today);
    const open = tasks.filter((t) => !t.done && !t.failed);
    const slot = tasks.find((t) => !t.done && !t.failed && t.startMin != null && t.startMin <= nowMin && nowMin < t.startMin + t.durMin) ?? null;
    const top = this.mostImportant(tasks, nowMin);
    const future = tasks.filter((t) => !t.done && !t.failed && t !== slot && t.startMin != null && t.startMin > nowMin).sort((a, b) => a.startMin - b.startMin);
    const next = future[0] ?? null;
    const todayStats = this.dayStats(today);
    const days = [];
    for (let i = 6; i >= 0; i -= 1) {
      const key = addDays(today, -i);
      const s = this.data.sample && this.data.history?.[key] ? this.data.history[key] : this.dayStats(key);
      days.push({ date: key.slice(5), planned: s.planned ?? 0, completed: s.completed ?? 0, isToday: i === 0 });
    }
    const meta = (t) => `${t.startMin != null ? fmtClock(t.startMin) : "any time"} · ${t.durMin} min · ${t.category}${t.startMin != null ? ` · +${t.xp} XP` : ""}`;
    const xpByCategory = { class: 0, study: 0, workout: 0, review: 0, exam: 0, break: 0, other: 0 };
    const taskById = new Map(this.data.tasks.map((t) => [t.id, t]));
    for (const e of this.data.ledger) {
      if (e.amount > 0 && e.taskId) {
        const task = taskById.get(e.taskId);
        if (task) {
          const cat = Object.prototype.hasOwnProperty.call(xpByCategory, task.category) ? task.category : "other";
          xpByCategory[cat] += e.amount;
        }
      }
    }
    const totalXp = this.totalXp();
    const xpAttributed = Object.values(xpByCategory).reduce((s, v) => s + v, 0);
    const xpUnattributed = totalXp - xpAttributed;
    const agenda = tasks.map((t) => ({
      id: t.id, title: t.title, time: t.startMin != null ? fmtClock(t.startMin) : "—", startMin: t.startMin, endMin: t.startMin != null ? t.startMin + t.durMin : null,
      durMin: t.durMin, xp: t.xp, category: t.category, priority: t.priority, done: !!t.done, failed: !!t.failed, partial: t.partial,
      important: !t.done && top ? t.id === top.id : false,
    }));
    return {
      rank, level, xpIntoLevel, xpForNext, totalXp,
      locked, rankTest: rt, rankXp, lifetimeXp: totalXp,
      streak: this.streak(), streakAtRisk: todayStats.planned > 0 && todayStats.earnedXp < todayStats.plannedXp / 2,
      xpToday: todayStats.earnedXp, xpGoalToday: todayStats.plannedXp,
      tasksDone: tasks.length - open.length, tasksTotal: tasks.length,
      tasksFailed: tasks.filter((t) => !!t.failed).length,
      xpByCategory, xpUnattributed,
      agenda, agendaDone: tasks.length - open.length,
      mostImportantId: top ? top.id : null,
      now: slot
        ? { kind: "slot", taskId: slot.id, title: slot.title, meta: meta(slot), pct: clamp(100 - ((slot.startMin + slot.durMin - nowMin) / slot.durMin) * 100, 2, 100), leftSec: Math.max(0, (slot.startMin + slot.durMin - nowMin) * 60) }
        : top ? { kind: "important", taskId: top.id, title: top.title, meta: meta(top), pct: 0, leftSec: null }
          : { kind: "none", taskId: null, title: tasks.length ? "All done for today" : "Nothing scheduled", meta: tasks.length ? "Nice work." : "", pct: 0, leftSec: null },
      next: next ? { taskId: next.id, title: next.title, meta: meta(next), startsInMin: next.startMin - nowMin } : null,
      proposal: this.data.proposal, sample: !!this.data.sample,
      week: WEEK_ORDER.map((d) => {
        const slots = (this.data.template ?? []).filter((s) => s.day === d).sort((a, b) => a.startMin - b.startMin);
        return { day: DAY_ABBR[d], isToday: now.getDay() === d, events: slots.map((s) => ({ templateId: s.id, time: fmtClock(s.startMin), title: s.title })) };
      }),
      template: this.data.template ?? [],
      days, config: cfg,
    };
  }

  // ---- AI proposals (validated before apply) ----
  setProposal(p) { this.data.proposal = p ?? null; this.save(); }
  applyProposal() {
    const p = this.data.proposal;
    const bad = (why) => { this.data.proposal = null; this.save(); return { ok: false, error: why }; };
    if (!p || !p.title || !Array.isArray(p.items) || !p.items.length) return bad("proposal failed validation: needs a title and items");
    const items = [];
    for (const item of p.items) {
      if (!item || typeof item.title !== "string" || !item.title.trim() || !item.time) return bad("proposal item failed validation: each item needs a title and a time");
      const startMin = parseClock(item.time);
      if (startMin == null) return bad(`proposal item failed validation: cannot read time "${item.time}"`);
      items.push({ title: item.title.trim().slice(0, 120), startMin, durMin: clamp(Number(item.duration_min ?? item.durMin) || 50, 5, 480), xp: clamp(Math.round(Number(item.xp) || 25), 1, 500), category: CATEGORIES.includes(item.category) ? item.category : "other", date: /^\d{4}-\d{2}-\d{2}$/.test(item.date ?? "") ? item.date : dayKey(this.now()) });
    }
    for (const it of items) this.data.tasks.push({ id: this.nextId(), title: it.title, date: it.date, startMin: it.startMin, durMin: it.durMin, xp: it.xp, category: it.category, priority: 2, done: false, doneAt: null, partial: 0, templateId: null });
    this.data.proposal = null;
    this.endSample();
    this.save();
    return { ok: true, added: items.length };
  }

  // ---- routine alerts: dedupe + overdue nags ----
  wasFired(key) { return !!this.data.fired?.[key]; }
  markFired(key) { (this.data.fired ??= {})[key] = true; this.pruneFired(); this.save(); }
  pruneFired() {
    const cutoff = addDays(dayKey(this.now()), -3);
    for (const k of Object.keys(this.data.fired ?? {})) { const d = k.slice(0, 10); if (d < cutoff) delete this.data.fired[k]; }
  }
  nagState(taskId) { return this.data.nags?.[taskId] ?? { count: 0, lastAt: 0 }; }
  recordNag(taskId, at) { (this.data.nags ??= {})[taskId] = { count: this.nagState(taskId).count + 1, lastAt: at }; this.save(); }
}

function formatModelLabel(cfg) {
  if (!cfg || typeof cfg !== "object") return "unknown model";
  const label = String(cfg.model || cfg.name || cfg.id || "").trim();
  let host = "";
  if (cfg.url) {
    try {
      const u = new URL(String(cfg.url));
      host = u.hostname === "127.0.0.1" || u.hostname === "localhost" ? "local" : u.hostname;
    } catch {
      host = "";
    }
  }
  if (label && host) return `${label} @ ${host}`;
  if (label) return label;
  if (host) return host;
  return "unknown model";
}

module.exports = { RoutineStore, DEFAULT_CONFIG, CATEGORIES, DAY_ABBR, WEEK_ORDER, RANK_ORDER, levelInfo, rankFor, xpForLevel, rankProgress, rankTest, validConfig, formatModelLabel };
