// KetCode — simple recurring jobs (Hermes-style cron, single-user simplification).
// Jobs are real objects on disk (cron.json), fire through the main process, survive
// restarts, and never replay old occurrences: a missed daily job runs at most ONCE
// after restart ('run_once'), stale ones expire. Idempotent ticks via lastRunAt.
const { readJson, writeJsonAtomic, uid } = require("./util.cjs");
const path = require("node:path");

const MAX_JOBS = 200;
const DAY_MS = 86400000;

class CronStore {
  constructor(dir, { now = () => Date.now() } = {}) {
    this.file = path.join(dir, "cron.json");
    this.now = now;
    this.data = this.load();
  }
  load() {
    const d = readJson(this.file, { jobs: [] });
    return { jobs: Array.isArray(d.jobs) ? d.jobs : [] };
  }
  persist() { writeJsonAtomic(this.file, this.data); }

  /** intervalMs: 86400000 (daily) or any ms; missed policy: 'run_once' | 'skip' | 'expire'. */
  create({ title, everyMs = DAY_MS, at = null, source = "user", policy = "run_once", payload = {} } = {}) {
    const t = String(title ?? "").trim().slice(0, 120);
    if (!t) throw new Error("A job needs a title.");
    const ms = Math.max(60000, Math.floor(Number(everyMs) || DAY_MS));
    const job = {
      id: uid("job"), title: t, everyMs: ms, source, policy: ["run_once", "skip", "expire"].includes(policy) ? policy : "run_once",
      at: Number.isFinite(at) ? Math.round(at) : this.now() + ms, // next run
      lastRunAt: null, createdAt: this.now(), enabled: true, runs: 0,
      payload: payload && typeof payload === "object" && !Array.isArray(payload) ? { ...payload } : {},
    };
    this.data.jobs.push(job);
    if (this.data.jobs.length > MAX_JOBS) this.data.jobs = this.data.jobs.slice(-MAX_JOBS);
    this.persist();
    return job;
  }
  list({ activeOnly = true } = {}) {
    return this.data.jobs.filter((j) => (activeOnly ? j.enabled : true)).sort((a, b) => a.at - b.at);
  }
  get(id) { return this.data.jobs.find((j) => j.id === id) ?? null; }
  disable(id) { return this.setEnabled(id, false); }
  enable(id) { return this.setEnabled(id, true); }
  setEnabled(id, enabled) {
    const j = this.get(id);
    if (!j) return null;
    j.enabled = Boolean(enabled);
    this.persist();
    return j;
  }
  remove(id) {
    const before = this.data.jobs.length;
    this.data.jobs = this.data.jobs.filter((j) => j.id !== id);
    if (this.data.jobs.length !== before) this.persist();
    return this.data.jobs.length !== before;
  }
  /** Moves the next run of an existing job (e.g. to the next nightly slot). */
  reschedule(id, at) {
    const j = this.get(id);
    if (!j || !Number.isFinite(at)) return null;
    j.at = Math.round(at);
    this.persist();
    return j;
  }

  /**
   * Progresses time. Returns [{ job, missed }] — at most ONE firing per tick, even if
   * several occurrences passed while the app was closed. Missed occurrences are dropped,
   * never replayed (policy 'run_once' runs once; 'skip'/'expire' never run late).
   */
  tick() {
    const now = this.now();
    const fired = [];
    let changed = false;
    for (const j of this.data.jobs) {
      if (!j.enabled || !Number.isFinite(j.at)) continue;
      if (now < j.at) continue;
      const missed = j.at < now - 60000;
      if (missed && j.policy !== "run_once") {
        // 'skip' / 'expire': drop the stale occurrence silently
        j.at = now + j.everyMs;
        j.lastMissedAt = now;
        changed = true;
        continue;
      }
      j.lastRunAt = now;
      j.at = now + j.everyMs;
      j.runs = (Number(j.runs) || 0) + 1;
      changed = true;
      fired.push({ job: { ...j }, missed, lastRunAt: j.lastRunAt, payload: j.payload ?? {} });
    }
    if (changed) this.persist();
    return fired;
  }
  /** Nearest upcoming run. */
  next() {
    const now = this.now();
    return this.list({ activeOnly: true }).find((j) => j.at >= now) ?? null;
  }
}

/** Next local occurrence of `hour`:00 (today if still ahead, else tomorrow). */
function nextNightlyAt(now = Date.now(), hour = 3) {
  const d = new Date(now);
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, 0, 0, 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  return next.getTime();
}

/** Ensures the single nightly self-review job exists. It writes a suggestion note only. */
function ensureNightlySelfReview(store, { now = Date.now(), hour = 3 } = {}) {
  const existing = store.list({ activeOnly: false }).find((j) => j?.payload?.kind === "nightly_self_review");
  if (existing) return existing;
  return store.create({
    title: "Nightly self-review (suggestion note only)",
    everyMs: DAY_MS,
    at: nextNightlyAt(now, hour),
    source: "system",
    policy: "run_once",
    payload: { kind: "nightly_self_review" },
  });
}

module.exports = { CronStore, DAY_MS, nextNightlyAt, ensureNightlySelfReview };