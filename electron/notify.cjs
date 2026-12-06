// KetCode V5.14.3 — Phase 1: the notification queue manager. Ket must never bombard the
// user: every user-facing card (alert / task / power / guardian) goes through ONE queue
// that rate-limits, dedupes, prioritises and collapses bursts. Background routine errors
// retry QUIETLY with exponential backoff and only surface once, after retries are spent.
// Pure Node (injectable clock + sleep), so it is fully unit-testable.
const { uid, sleep } = require("./util.cjs");

const PRIORITIES = { critical: 0, high: 1, info: 2 };
const PRIO_ORDER = ["critical", "high", "info"];

class NotificationQueue {
  /**
   * @param {object} opts
   * @param {() => number} opts.now            injectable clock
   * @param {(ms:number)=>Promise<void>} opts.sleep injectable sleep
   * @param {number} opts.maxPerMin   soft cap per rolling minute (critical bypasses it)
   * @param {number} opts.minGapMs    minimum spacing between two deliveries
   * @param {number} opts.dedupeMs    identical key inside this window is dropped+counted
   * @param {(e:object)=>void} opts.log  error logger (ketlog)
   */
  constructor({ now = () => Date.now(), sleep: sleeper = sleep, maxPerMin = 6, minGapMs = 1200, dedupeMs = 60000, log = null, onSuppressed = null } = {}) {
    this.now = now;
    this.sleep = sleeper;
    this.maxPerMin = maxPerMin;
    this.minGapMs = minGapMs;
    this.dedupeMs = dedupeMs;
    this.log = log;
    this.onSuppressed = onSuppressed || null;
    this.queue = [];            // [{id, key, priority, fire, title, enqueuedAt}]
    this.delivered = [];        // [{at, key, title}] — last 100 deliveries (rate window)
    this.suppressedByKey = new Map(); // key -> {count, firstAt, lastAt, title}
    this.draining = false;
    this.collapsed = 0;         // info-tier items dropped by queue pressure (summarised)
  }

  get config() { return { maxPerMin: this.maxPerMin, minGapMs: this.minGapMs, dedupeMs: this.dedupeMs }; }

  /** Rate window: deliveries in the last 60 s. */
  recentCount() {
    const cutoff = this.now() - 60000;
    this.delivered = this.delivered.filter((d) => d.at >= cutoff);
    return this.delivered.length;
  }

  /**
   * Enqueue a notification. Returns { queued, deduped }.
   *  - same key inside dedupeMs: dropped (deduped=true), counted for the collapse summary
   *  - priority "critical" bypasses the per-minute cap (power, strict tasks) but is still deduped
   */
  push({ key, priority = "info", fire, title = "" }) {
    const prio = PRIORITIES[priority] != null ? priority : "info";
    const t = this.now();
    if (key) {
      const dup = this.delivered.find((d) => d.key === key && t - d.at < this.dedupeMs) || this.queue.find((q) => q.key === key);
      if (dup) {
        const rec = this.suppressedByKey.get(key) ?? { count: 0, firstAt: t, lastAt: t, title };
        rec.count += 1; rec.lastAt = t;
        this.suppressedByKey.set(key, rec);
        return { queued: false, deduped: true };
      }
    }
    // queue pressure: info-tier bursts beyond 30 pending collapse into the summary
    if (prio !== "critical" && this.queue.filter((q) => q.priority !== "critical").length >= 30) {
      this.collapsed += 1;
      return { queued: false, collapsed: true };
    }
    this.queue.push({ id: uid("nq"), key: key ?? uid("nq"), priority: prio, fire, title, enqueuedAt: t });
    this.queue.sort((a, b) => PRIORITIES[a.priority] - PRIORITIES[b.priority] || a.enqueuedAt - b.enqueuedAt);
    this.drain();
    return { queued: true, deduped: false };
  }

  /** Delivers due items: priority order, spacing minGapMs, capped at maxPerMin/min (except critical). */
  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const idx = this.queue.findIndex((q) => q.priority === "critical") >= 0
          ? this.queue.findIndex((q) => q.priority === "critical")
          : 0;
        const item = this.queue[idx];
        if (item.priority !== "critical") {
          if (this.recentCount() >= this.maxPerMin) {
            // soft cap hit: non-critical work waits for the next drain window
            setTimeout(() => this.drain(), Math.max(500, this.minGapMs));
            if (this.draining) this.draining = false;
            return;
          }
        }
        this.queue.splice(idx, 1);
        // book the delivery BEFORE the (possibly async) fire, so a burst of identical
        // pushes during one delivery tick is still deduped correctly
        this.delivered.push({ at: this.now(), key: item.key, title: item.title });
        if (this.delivered.length > 100) this.delivered.splice(0, this.delivered.length - 100);
        try { await item.fire(); } catch (e) { try { this.log?.({ kind: "notify:error", text: `delivery failed for "${item.title}": ${e?.message ?? e}` }); } catch { /* logging must never throw */ } }
        if (this.queue.length > 0 && this.minGapMs > 0) await this.sleep(this.minGapMs);
      }
    } finally {
      if (this.draining) this.draining = false;
    }
  }

  /** How many identical notifications were swallowed (for the collapse summary card). */
  suppressionSummary() {
    const rows = [...this.suppressedByKey.values()].filter((r) => r.count > 0);
    const total = rows.reduce((n, r) => n + r.count, 0) + this.collapsed;
    return { total, rows: rows.slice(-5), collapsed: this.collapsed };
  }

  /** One summary card for everything that was suppressed (fires once, info tier). */
  flushSuppressed(fireSummary) {
    const s = this.suppressionSummary();
    if (s.total === 0) return { ok: false, nothing: true };
    this.suppressedByKey.clear();
    this.collapsed = 0;
    this.push({ key: `summary:${Math.floor(this.now() / 300000)}`, priority: "info", title: "Ket kept it quiet", fire: () => fireSummary(s) });
    return { ok: true, ...s };
  }

  _resetForTest() { this.queue = []; this.delivered = []; this.suppressedByKey.clear(); this.collapsed = 0; }
}

/**
 * Quiet retry with exponential backoff for background work (routine ticks, purge, …).
 * - retries: total attempts (default 3)
 * - baseMs: first retry after baseMs, then 2x each round (1s → 2s → 4s) + up to 25% jitter
 * - every failure is logged (log callback); after the LAST attempt fails, onGiveUp fires
 *   ONCE — the single user-facing notification. Never a popup per failure.
 */
async function withQuietRetry(fn, { name = "task", tries = 3, baseMs = 1000, sleep: sleeper = sleep, log = null, onGiveUp = null, jitter = true } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const waitMs = Math.round(baseMs * 2 ** (attempt - 1) * (jitter ? 1 + Math.random() * 0.25 : 1));
      try { log?.({ kind: "bg:error", text: `${name} failed (attempt ${attempt}/${tries}): ${e?.message ?? e}` }); } catch { /* never throw from logging */ }
      if (attempt < tries) await sleeper(waitMs);
    }
  }
  try {
    log?.({ kind: "bg:exhausted", text: `${name} gave up after ${tries} tries: ${lastErr?.stack ?? lastErr?.message ?? lastErr}` });
    onGiveUp?.(lastErr);
  } catch { /* give-up handler must never throw */ }
  return null;
}

module.exports = { NotificationQueue, withQuietRetry, PRIORITIES };
