// KetCode V5.14.3 — Phase 2: the "KeT Study" store. One JSON file (study.json, atomic
// writes) holding everything the study dashboard needs: focus sessions (Pomodoro or
// custom), the knowledge hub (notes, PDFs, images, pastes), flashcards with spaced
// repetition, AI summaries, and progress analytics (streaks, topics, weak areas,
// upcoming reviews). Pure Node — injectable clock, fully unit-testable.
const path = require("node:path");
const { readJson, writeJsonAtomic, uid, clamp, dayKey, fromDayKey } = require("./util.cjs");

const MAX_MATERIALS = 300;
const MAX_TEXT = 120000;      // characters of extracted text kept per material
const MAX_CARDS = 2000;
const SRS_INTERVALS = [1, 2, 4, 7, 15, 30, 60]; // days per box (SM-2 lite)

class StudyStore {
  constructor(dir, { now = () => Date.now() } = {}) {
    this.file = path.join(dir, "study.json");
    this.now = now;
    this.data = this.load();
  }
  load() {
    const d = readJson(this.file, {});
    return {
      sessions: Array.isArray(d.sessions) ? d.sessions.slice(-400) : [],
      materials: Array.isArray(d.materials) ? d.materials.slice(-MAX_MATERIALS) : [],
      cards: Array.isArray(d.cards) ? d.cards.slice(-MAX_CARDS) : [],
      summaries: Array.isArray(d.summaries) ? d.summaries.slice(-200) : [],
      progress: (d.progress && typeof d.progress === "object" && !Array.isArray(d.progress)) ? d.progress : {},
      config: {
        focusMin: 25, breakMin: 5, longBreakMin: 15, cyclesBeforeLongBreak: 4,
        blockerEnabled: false, blockedSites: [], ...(d.config && typeof d.config === "object" && !Array.isArray(d.config) ? d.config : {}),
      },
    };
  }
  persist() { writeJsonAtomic(this.file, this.data); }
  setConfig(patch) {
    const c = this.data.config;
    c.focusMin = clamp(Math.round(Number(patch.focusMin ?? c.focusMin) || c.focusMin), 5, 180);
    c.breakMin = clamp(Math.round(Number(patch.breakMin ?? c.breakMin) || c.breakMin), 1, 60);
    c.longBreakMin = clamp(Math.round(Number(patch.longBreakMin ?? c.longBreakMin) || c.longBreakMin), 5, 90);
    c.cyclesBeforeLongBreak = clamp(Math.round(Number(patch.cyclesBeforeLongBreak ?? c.cyclesBeforeLongBreak) || c.cyclesBeforeLongBreak), 2, 8);
    if (typeof patch.blockerEnabled === "boolean") c.blockerEnabled = patch.blockerEnabled;
    if (Array.isArray(patch.blockedSites)) c.blockedSites = patch.blockedSites.map((s) => String(s ?? "").trim()).filter(Boolean).slice(0, 40);
    this.persist();
    return { ...c };
  }
  getConfig() { return { ...this.data.config }; }

  // ---------------- focus sessions ----------------
  /** Starts a focus session. Only ONE can be active at a time (an old one is closed first). */
  startSession({ topic = "Study", focusMin = null, breakMin = null, mode = "pomodoro" } = {}) {
    const c = this.data.config;
    const active = this.activeSession();
    if (active) this.endSession({ completed: false, reason: "superseded" });
    const s = {
      id: uid("st"), topic: String(topic).trim().slice(0, 80) || "Study",
      mode: ["pomodoro", "custom", "free"].includes(mode) ? mode : "pomodoro",
      plannedMin: clamp(Math.round(Number(focusMin ?? c.focusMin) || c.focusMin), 1, 240),
      breakMin: clamp(Math.round(Number(breakMin ?? c.breakMin) || c.breakMin), 1, 60),
      startMs: this.now(), endMs: null, completed: false, reason: "",
    };
    this.data.sessions.push(s);
    this.persist();
    return s;
  }
  activeSession() {
    return this.data.sessions.find((s) => s.endMs == null) ?? null;
  }
  /** Ends the active session and books the focus time into progress. */
  endSession({ completed = true, reason = "" } = {}) {
    const s = this.activeSession();
    if (!s) return null;
    s.endMs = this.now();
    s.completed = Boolean(completed);
    s.reason = String(reason ?? "").slice(0, 120);
    const ms = Math.max(0, s.endMs - s.startMs);
    const day = dayKey(new Date(s.startMs));
    const p = (this.data.progress[day] ??= { focusMs: 0, sessions: 0, cards: 0 });
    p.focusMs = (p.focusMs ?? 0) + ms;
    p.sessions = (p.sessions ?? 0) + 1;
    if (completed) {
      const tp = (this.data.progress.topics ??= {});
      const rec = (tp[s.topic] ??= { focusMs: 0, sessions: 0, reviews: 0, misses: 0 });
      rec.focusMs = (rec.focusMs ?? 0) + ms;
      rec.sessions = (rec.sessions ?? 0) + 1;
    }
    this.persist();
    return s;
  }
  /** Ticker for the UI: seconds left in the current phase + phase name. */
  sessionClock() {
    const s = this.activeSession();
    if (!s) return null;
    const c = this.data.config;
    const cycleMs = (s.plannedMin + s.breakMin) * 60000;
    const elapsed = this.now() - s.startMs;
    const inCycle = elapsed % cycleMs;
    const phase = inCycle < s.plannedMin * 60000 ? "focus" : "break";
    const leftMs = (phase === "focus" ? s.plannedMin * 60000 - inCycle : cycleMs - inCycle);
    const cycle = Math.floor(elapsed / cycleMs) + 1;
    return { session: s, phase, leftMs: Math.max(0, leftMs), cycle, longBreakAfter: c.cyclesBeforeLongBreak, nextLongBreak: (c.cyclesBeforeLongBreak - (cycle % c.cyclesBeforeLongBreak || c.cyclesBeforeLongBreak)) };
  }

  // ---------------- knowledge hub: materials ----------------
  addMaterial({ kind = "note", title = "", text = "", tags = [] } = {}) {
    if (!["note", "pdf", "image", "paste", "summary"].includes(kind)) throw new Error("Unknown material kind.");
    const t = String(title ?? "").trim().slice(0, 120) || (kind === "pdf" ? "PDF" : kind === "image" ? "Image" : "Note");
    const m = {
      id: uid("mat"), kind, title: t, text: String(text ?? "").slice(0, MAX_TEXT),
      tags: Array.isArray(tags) ? tags.map((x) => String(x).slice(0, 30)).slice(0, 8) : [],
      createdAt: this.now(),
    };
    this.data.materials.push(m);
    if (this.data.materials.length > MAX_MATERIALS) this.data.materials.splice(0, this.data.materials.length - MAX_MATERIALS);
    this.persist();
    return m;
  }
  updateMaterial(id, patch = {}) {
    const m = this.data.materials.find((x) => x.id === id);
    if (!m) return null;
    if (patch.title != null) m.title = String(patch.title).trim().slice(0, 120) || m.title;
    if (patch.text != null) m.text = String(patch.text).slice(0, MAX_TEXT);
    if (Array.isArray(patch.tags)) m.tags = patch.tags.map((x) => String(x).slice(0, 30)).slice(0, 8);
    this.persist();
    return m;
  }
  deleteMaterial(id) {
    const n = this.data.materials.length;
    this.data.materials = this.data.materials.filter((m) => m.id !== id);
    this.data.cards = this.data.cards.filter((c) => c.materialId !== id);
    this.persist();
    return { ok: this.data.materials.length < n };
  }
  listMaterials(q = "") {
    const s = String(q ?? "").toLowerCase().trim();
    return this.data.materials
      .filter((m) => !s || m.title.toLowerCase().includes(s) || m.text.toLowerCase().includes(s) || (m.tags ?? []).some((t) => t.toLowerCase().includes(s)))
      .slice().reverse();
  }
  material(id) { return this.data.materials.find((m) => m.id === id) ?? null; }

  /** Flashcards from a material (AI-made or manual): {front, back, materialId}. */
  addCards(items, materialId = null) {
    const made = [];
    for (const it of items.slice(0, 100)) {
      const front = String(it?.front ?? "").trim().slice(0, 300);
      const back = String(it?.back ?? "").trim().slice(0, 600);
      if (!front || !back) continue;
      made.push({
        id: uid("fc"), materialId: it.materialId ?? materialId, front, back,
        box: 0, dueDay: dayKey(new Date(this.now())), reps: 0, misses: 0, createdAt: this.now(),
      });
    }
    this.data.cards.push(...made);
    if (this.data.cards.length > MAX_CARDS) this.data.cards.splice(0, this.data.cards.length - MAX_CARDS);
    this.persist();
    return made;
  }
  deleteCard(id) { const n = this.data.cards.length; this.data.cards = this.data.cards.filter((c) => c.id !== id); this.persist(); return { ok: this.data.cards.length < n }; }
  /** SRS grading: quality >= 3 ("got it") promotes a box, else resets it. */
  gradeCard(id, quality) {
    const c = this.data.cards.find((x) => x.id === id);
    if (!c) return null;
    const ok = Number(quality) >= 3;
    c.reps = (c.reps ?? 0) + 1;
    if (ok) c.box = Math.min(SRS_INTERVALS.length - 1, (c.box ?? 0) + 1);
    else { c.box = 0; c.misses = (c.misses ?? 0) + 1; }
    c.dueDay = dayKey(new Date(this.now() + SRS_INTERVALS[c.box] * 86400000));
    // progress + weak-area bookkeeping (per card topic = its material title or "cards")
    const topic = this.data.materials.find((m) => m.id === c.materialId)?.title ?? "General cards";
    const tp = (this.data.progress.topics ??= {});
    const rec = (tp[topic] ??= { focusMs: 0, sessions: 0, reviews: 0, misses: 0 });
    rec.reviews = (rec.reviews ?? 0) + 1;
    if (!ok) rec.misses = (rec.misses ?? 0) + 1;
    const day = dayKey(new Date(this.now()));
    (this.data.progress[day] ??= { focusMs: 0, sessions: 0, cards: 0 });
    this.data.progress[day].cards = (this.data.progress[day].cards ?? 0) + 1;
    this.persist();
    return c;
  }
  dueCards() {
    const today = dayKey(new Date(this.now()));
    return this.data.cards.filter((c) => c.dueDay <= today).sort((a, b) => a.dueDay.localeCompare(b.dueDay));
  }

  /** AI summaries ride along with their material. */
  addSummary({ materialId = null, text = "" } = {}) {
    const s = { id: uid("sum"), materialId, text: String(text ?? "").slice(0, 20000), createdAt: this.now() };
    this.data.summaries.push(s);
    this.persist();
    return s;
  }
  summariesFor(materialId) { return this.data.summaries.filter((s) => s.materialId === materialId).reverse(); }

  // ---------------- progress analytics ----------------
  /** Consecutive days (ending today or yesterday) with at least one completed/any session. */
  streak() {
    let n = 0;
    const d = new Date(this.now());
    if (!this.data.progress[dayKey(d)]) d.setDate(d.getDate() - 1); // today empty: streak may end yesterday
    while (this.data.progress[dayKey(d)] && (this.data.progress[dayKey(d)].focusMs > 0 || this.data.progress[dayKey(d)].sessions > 0 || this.data.progress[dayKey(d)].cards > 0)) {
      n += 1;
      d.setDate(d.getDate() - 1);
    }
    return n;
  }
  todayProgress() {
    const p = this.data.progress[dayKey(new Date(this.now()))] ?? { focusMs: 0, sessions: 0, cards: 0 };
    return { focusMs: p.focusMs ?? 0, sessions: p.sessions ?? 0, cards: p.cards ?? 0 };
  }
  last14Days() {
    const out = [];
    const d = new Date(this.now());
    d.setDate(d.getDate() - 13);
    for (let i = 0; i < 14; i += 1) {
      const p = this.data.progress[dayKey(d)] ?? { focusMs: 0, sessions: 0, cards: 0 };
      out.push({ day: dayKey(d), focusMs: p.focusMs ?? 0, sessions: p.sessions ?? 0, cards: p.cards ?? 0 });
      d.setDate(d.getDate() + 1);
    }
    return out;
  }
  /** Weak areas: topics ranked by miss rate over their review history (>= 2 reviews). */
  weakAreas() {
    const tp = this.data.progress.topics ?? {};
    return Object.entries(tp)
      .map(([topic, r]) => ({ topic, reviews: r.reviews ?? 0, misses: r.misses ?? 0, rate: (r.reviews ?? 0) > 0 ? (r.misses ?? 0) / r.reviews : 0, focusMs: r.focusMs ?? 0 }))
      .filter((x) => x.reviews >= 2 && x.rate > 0)
      .sort((a, b) => b.rate - a.rate)
      .slice(0, 5);
  }
  /** Upcoming review schedule: due cards per day for the next 7 days. */
  reviewSchedule() {
    const out = [];
    const d = new Date(this.now());
    for (let i = 0; i < 7; i += 1) {
      const key = dayKey(d);
      out.push({ day: key, due: this.data.cards.filter((c) => c.dueDay === key).length, overdue: i === 0 ? this.data.cards.filter((c) => c.dueDay < key).length : 0 });
      d.setDate(d.getDate() + 1);
    }
    return out;
  }
  topics() {
    const tp = this.data.progress.topics ?? {};
    return Object.entries(tp).map(([topic, r]) => ({ topic, ...r })).sort((a, b) => (b.focusMs ?? 0) - (a.focusMs ?? 0));
  }

  /** Everything the dashboard needs in one call. */
  snapshot() {
    return {
      active: this.activeSession(),
      config: this.getConfig(),
      today: this.todayProgress(),
      streak: this.streak(),
      last14: this.last14Days(),
      weakAreas: this.weakAreas(),
      schedule: this.reviewSchedule(),
      topics: this.topics(),
      dueCount: this.dueCards().length,
      materials: this.listMaterials().slice(0, 200),
      cardsTotal: this.data.cards.length,
    };
  }
}

module.exports = { StudyStore, SRS_INTERVALS };
