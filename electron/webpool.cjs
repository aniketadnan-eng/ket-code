// KetCode V5.14 — web pool: one queue per free web AI service (Gemini, ChatGPT, Z.ai,
// DeepSeek, Copilot for images) on top of webconsult.cjs. Aniket's tokens are spent on
// orchestration only; the heavy generation goes to the free web chats.
//
// Per-service state (data/webpool.json, reset daily):
//   enabled, signedIn (null = unknown/detect on next job, true, false), dailyCount,
//   dailyCap (DEFAULT 40, 0 = unlimited), cooldownUntil, lastError, consecutiveFails,
//   caps: { text|code|image: "unverified" | "ok" }  — "ok" only after one real success
//   on his machine. Never assume more.
// Selection: eligible = enabled + not known signed-out + under cap + not cooling down +
//   capability matches. Rotate to the fewest uses today (ties: least recently used).
// Pacing: 4 s minimum gap per service + 0-4 s random jitter, ONE job at a time per
//   service. Different services run in parallel (swarm workers each get another one).
// Two consecutive failures = 1 h cooldown, said out loud in the tool result. Daily cap
// is a hard stop. Every send is appended to data/web-sends.log.
// CAPTCHA / login walls / rate limits keep the V5.13 behaviour: pop the window, wait for
// the user. Never bypass, never create accounts, never unattended bulk loops.
const fs = require("node:fs");
const path = require("node:path");
const { readJson, writeJsonAtomic, dayKey } = require("./util.cjs");
const { isQuestionEcho } = require("./webconsult.cjs");

const SERVICES = [
  { id: "gemini", name: "Gemini (web)", capabilities: ["text", "code", "image"] },
  { id: "chatgpt", name: "ChatGPT (web)", capabilities: ["text", "code"] },
  { id: "zai", name: "Z.ai (web)", capabilities: ["text", "code"] },
  { id: "deepseek", name: "DeepSeek (web)", capabilities: ["text", "code"] },
  { id: "copilot", name: "Copilot (web)", capabilities: ["image"] },
];
const DEFAULT_CAP = 40;
const COOLDOWN_MS = 60 * 60 * 1000;

const capsFor = (def) => Object.fromEntries(def.capabilities.map((c) => [c, "unverified"]));
const svcName = (id) => SERVICES.find((s) => s.id === id)?.name ?? id;

class WebPool {
  /**
   * dataDir: state + web-sends.log live here.
   * deps (all injectable for tests): createConsult(serviceId) -> webconsult-like driver
   *   with ask/askImage; now(); sleepFn(ms); jitterFn() -> extra 0-4 s; minGapMs.
   */
  constructor(dataDir, { createConsult = null, now = () => Date.now(), sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)), jitterFn = () => Math.floor(Math.random() * 4001), minGapMs = 4000 } = {}) {
    this.stateFile = path.join(dataDir, "webpool.json");
    this.logFile = path.join(dataDir, "web-sends.log");
    this.createConsult = createConsult;
    this.now = now;
    this.sleepFn = sleepFn;
    this.jitterFn = jitterFn;
    this.minGapMs = minGapMs;
    this.consults = new Map();   // serviceId -> consult instance (lazy, one per service)
    this.queues = new Map();     // serviceId -> promise tail (serialization per service)
    this.lastStart = new Map();  // serviceId -> last job start ms
    this.inFlight = new Set();   // serviceIds with a queued/running job (rotation hint)
    this.state = this.load();
  }

  load() {
    const today = dayKey(new Date(this.now()));
    const fresh = () => {
      const services = {};
      for (const def of SERVICES) services[def.id] = this.freshService(def);
      return { date: today, services, totals: { date: today, requests: 0, codeResponseChars: 0 } };
    };
    const d = readJson(this.stateFile, null);
    const st = d && typeof d === "object" && d.services && typeof d.services === "object" ? d : fresh();
    let changed = false;
    for (const def of SERVICES) {
      if (!st.services[def.id] || typeof st.services[def.id] !== "object") { st.services[def.id] = this.freshService(def); changed = true; }
      const s = st.services[def.id];
      s.caps = { ...capsFor(def), ...(s.caps ?? {}) }; // shipped defaults first, his successes keep
      if (s.enabled === undefined) { s.enabled = true; changed = true; }
    }
    if (st.date !== today) { // new day: counts, fails and totals reset; sign-in state survives
      for (const id of Object.keys(st.services)) { st.services[id].dailyCount = 0; st.services[id].consecutiveFails = 0; }
      st.date = today;
      st.totals = { date: today, requests: 0, codeResponseChars: 0 };
      changed = true;
    }
    if (!st.totals || typeof st.totals !== "object") { st.totals = { date: today, requests: 0, codeResponseChars: 0 }; changed = true; }
    if (changed) this.persist(st);
    return st;
  }
  freshService(def) {
    return { enabled: true, signedIn: null, dailyCount: 0, dailyCap: DEFAULT_CAP, cooldownUntil: 0, lastError: "", consecutiveFails: 0, caps: capsFor(def), lastUsedAt: 0 };
  }
  persist(st = this.state) { try { writeJsonAtomic(this.stateFile, st); } catch { /* read-only profile: keep working in memory */ } }

  /** Eligibility: enabled, not known signed-out, under cap, not cooling down, capability. */
  isEligible(id, capability) {
    const def = SERVICES.find((s) => s.id === id);
    const st = this.state.services[id];
    if (!def || !st) return false;
    if (st.enabled === false) return false;
    if (st.signedIn === false) return false;
    if ((st.cooldownUntil ?? 0) > this.now()) return false;
    if ((st.dailyCap ?? 0) > 0 && (st.dailyCount ?? 0) >= st.dailyCap) return false;
    if (capability && !def.capabilities.includes(capability)) return false;
    return true;
  }

  /** Picks a service id: `prefer` if eligible, else the fewest uses today (ties: LRU). */
  pick(capability, { prefer } = {}) {
    if (prefer && this.isEligible(prefer, capability)) return prefer;
    const ids = SERVICES.map((s) => s.id).filter((id) => this.isEligible(id, capability));
    if (!ids.length) return null;
    ids.sort((a, b) => {
      const sa = this.state.services[a], sb = this.state.services[b];
      const ka = (sa.dailyCount ?? 0) + (this.inFlight.has(a) ? 1 : 0);
      const kb = (sb.dailyCount ?? 0) + (this.inFlight.has(b) ? 1 : 0);
      return (ka - kb) || ((sa.lastUsedAt ?? 0) - (sb.lastUsedAt ?? 0));
    });
    return ids[0];
  }

  /** Serializes jobs per service; different services are independent. */
  runExclusive(id, fn) {
    const prev = this.queues.get(id) ?? Promise.resolve();
    const job = prev.then(fn, fn);
    this.queues.set(id, job.catch(() => {}));
    return job;
  }

  async respectGap(id) {
    const last = this.lastStart.get(id) ?? 0;
    const wait = Math.max(0, last + this.minGapMs + Math.max(0, this.jitterFn()) - this.now());
    if (wait > 0) await this.sleepFn(wait);
    this.lastStart.set(id, this.now());
  }

  consultFor(id) {
    if (!this.consults.has(id)) {
      if (!this.createConsult) throw new Error("Web pool unavailable in this build.");
      this.consults.set(id, this.createConsult(id));
    }
    return this.consults.get(id);
  }

  logSend(id, capability, prompt, attachments = []) {
    try {
      const head = `=== ${new Date(this.now()).toISOString()} ${id} ${capability} ${String(prompt).length} chars${(attachments ?? []).length ? ` ${attachments.length} file(s): ${attachments.map((a) => a.name).join(", ")}` : ""} ===`;
      fs.appendFileSync(this.logFile, `${head}\n${String(prompt)}\n\n`, "utf8");
    } catch { /* read-only profile */ }
  }

  /**
   * One job on one service. Returns the consult result plus { serviceId, sentChars,
   * sentLines, cooldownNote } or { ok:false, noService:true, reason } when nothing is
   * eligible. Login walls / CAPTCHA are user-action states, not service failures.
   * V5.14.5: `attachments` ([{name, mime, b64}]) ride along as REAL uploads into the
   * chat; `wantMedia` collects the images/files the web AI sends back into result.media.
   */
  /** V5.14.21 PATCH 2: WHY a service is not eligible right now (for the loud, non-rotating error). */
  whyNot(id, capability) {
    const st = this.state.services[id];
    const def = SERVICES.find((s) => s.id === id);
    if (!st || !def) return "no such service";
    if (st.enabled === false) return "disabled in Settings";
    if (st.signedIn === false) return "needs a sign-in";
    if ((st.cooldownUntil ?? 0) > this.now()) return `cooling down until ${new Date(st.cooldownUntil).toLocaleTimeString()}`;
    if ((st.dailyCap ?? 0) > 0 && (st.dailyCount ?? 0) >= st.dailyCap) return `at its daily cap (${st.dailyCap})`;
    if (capability && !def.capabilities.includes(capability)) return `cannot handle ${capability} jobs`;
    return "not eligible";
  }

  async runJob({ capability, prompt, prefer = null, serviceId = null, visible = false, timeoutMs = 10000, loginWaitMs = 12000, onUserNotify = null, onChunk = null, maxChars = 30000, maxAnswerChars = 60000, attachments = [], wantMedia = false, resumeUrl = "" }) {
    prefer = prefer || serviceId;
    // V5.14.21 PATCH 5: a NAMED service bypasses the cooldown. The cooldown exists so
    // unnamed auto-rotation avoids a flaky site — but "ask gemini" is an explicit request;
    // skipping it silently sent the question to another AI. Only the cooldown is bypassed:
    // disabled / signed-out / daily-cap are real limits and still refuse loudly.
    if (prefer && !this.isEligible(prefer, capability)) {
      const st = this.state.services[prefer];
      const def = SERVICES.find((s) => s.id === prefer);
      const onlyCooldown = def && st && st.enabled !== false && st.signedIn !== false
        && !((st.dailyCap ?? 0) > 0 && (st.dailyCount ?? 0) >= st.dailyCap)
        && (!capability || def.capabilities.includes(capability))
        && (st.cooldownUntil ?? 0) > this.now();
      if (onlyCooldown) {
        st.cooldownUntil = 0; // lift it for this explicit request
        st.consecutiveFails = 0;
        this.persist();
      }
    }
    const picked = this.pick(capability, { prefer });
    if (!picked) return { ok: false, noService: true, reason: this.noServiceReason(capability) };
    // V5.14.21 PATCH 2 (no silent rotation): when the caller named a service ("ask gemini"
    // -> web_consult service:"gemini" -> prefer), NEVER quietly run the job on a different
    // service. Without this, one Gemini failure put gemini in cooldown and the very next
    // call silently went to ChatGPT. A named service that is unavailable = loud, retryable error.
    if (prefer && picked !== prefer) {
      return { ok: false, noService: true, serviceId: prefer, service: svcName(prefer), reason: `${svcName(prefer)} is not available right now (${this.whyNot(prefer, capability)}) — try again, or ask without naming a service to auto-rotate.` };
    }
    this.inFlight.add(picked);
    const job = this.runExclusive(picked, async () => {
      const st = this.state.services[picked];
      const t = this.now();
      if (st.enabled === false) return { ok: false, reason: `${svcName(picked)} is disabled — enable it in Settings → Models → Web services.`, service: svcName(picked) };
      if (st.signedIn === false) return { ok: false, needsLogin: true, reason: `${svcName(picked)} needs a sign-in — open it once from Settings → Models → Web services.`, service: svcName(picked) };
      if ((st.cooldownUntil ?? 0) > t) return { ok: false, reason: `${svcName(picked)} is cooling down (until ${new Date(st.cooldownUntil).toLocaleTimeString()}).`, service: svcName(picked) };
      if ((st.dailyCap ?? 0) > 0 && (st.dailyCount ?? 0) >= st.dailyCap) return { ok: false, reason: `${svcName(picked)} hit its daily cap (${st.dailyCap}).`, service: svcName(picked) };
      await this.respectGap(picked);
      this.logSend(picked, capability, prompt, attachments);
      let r;
      try {
        // V5.14.4: maxChars/maxAnswerChars are caller-overridable — self_review sends a
        // large prompt (the app's own source) and expects a large multi-file reply
        const opts = { serviceId: picked, timeoutMs, visible, loginWaitMs, maxChars, maxAnswerChars, onUserNotify, onChunk, attachments, wantMedia, ...(resumeUrl ? { resumeUrl } : {}) };
        r = capability === "image"
          ? await this.consultFor(picked).askImage(String(prompt), opts)
          : await this.consultFor(picked).ask(String(prompt), opts);
      } catch (e) {
        r = { ok: false, reason: String(e?.message ?? e), service: svcName(picked) };
      }
      if (r && r.ok === true && isQuestionEcho(r.answer, prompt)) {
        r = { ...r, ok: false, echo: true, reason: `${svcName(picked)} (web): the captured reply only repeated the question — no new answer was returned.` };
      }
      const note = this.noteResult(picked, { capability, result: r });
      // Label by the service we actually dispatched to; the driver's svc.name can lag
      // behind shared-window fallbacks and mislabel the answer.
      return { ...r, service: svcName(picked), serviceId: picked, cooldownNote: note.cooldownNote ?? null, sentChars: String(prompt).length, sentLines: String(prompt).split("\n").length };
    });
    try { return await job; } finally { this.inFlight.delete(picked); }
  }

  /** Updates counters/fails/cooldown/caps. Returns { cooldownNote? } for the tool card. */
  noteResult(id, { capability, result }) {
    const st = this.state.services[id];
    const out = {};
    st.lastUsedAt = this.now();
    const userAction = result.needsLogin === true || result.captcha === true;
    if (!userAction) { st.dailyCount = (st.dailyCount ?? 0) + 1; this.state.totals.requests = (this.state.totals.requests ?? 0) + 1; }
    if (result.ok) {
      st.consecutiveFails = 0;
      st.signedIn = true;
      st.lastError = "";
      if (capability && st.caps && capability in st.caps) st.caps[capability] = "ok";
      // the honest saving metric: only code answers actually stay OUT of the paid models
      if (capability === "code") this.state.totals.codeResponseChars = (this.state.totals.codeResponseChars ?? 0) + String(result.answer ?? "").length;
    } else if (result.needsLogin === true) {
      st.signedIn = false;
      st.lastError = "login wall";
    } else if (result.captcha === true) {
      st.lastError = "captcha";
    } else {
      st.consecutiveFails = (st.consecutiveFails ?? 0) + 1;
      st.lastError = String(result.reason ?? "failed").slice(0, 200);
      if (result.rateLimited === true || st.consecutiveFails >= 2) {
        st.cooldownUntil = this.now() + COOLDOWN_MS;
        st.consecutiveFails = 0;
        out.cooldownNote = `${svcName(id)} ${result.rateLimited === true ? "hit its rate limit" : "failed twice in a row"} — cooling it down for 1 hour.`;
      }
    }
    this.persist();
    return out;
  }

  noServiceReason(capability) {
    const t = this.now();
    const parts = [];
    for (const def of SERVICES) {
      if (capability && !def.capabilities.includes(capability)) continue;
      const st = this.state.services[def.id] ?? {};
      if (st.enabled === false) parts.push(`${def.name}: disabled`);
      else if (st.signedIn === false) parts.push(`${def.name}: signed out`);
      else if ((st.cooldownUntil ?? 0) > t) parts.push(`${def.name}: cooling down`);
      else if ((st.dailyCap ?? 0) > 0 && (st.dailyCount ?? 0) >= (st.dailyCap ?? 0)) parts.push(`${def.name}: daily cap (${st.dailyCap})`);
    }
    return `No web service available for "${capability}" right now — ${parts.join(" · ") || "none configured"}. Manage them in Settings → Models → Web services.`;
  }

  // ---- settings-card API ----
  setEnabled(id, v) { const st = this.state.services[id]; if (!st) return { ok: false, error: "No such service" }; st.enabled = v !== false; this.persist(); return { ok: true }; }
  setCap(id, n) { const st = this.state.services[id]; if (!st) return { ok: false, error: "No such service" }; st.dailyCap = Math.max(0, Math.min(500, Math.round(Number(n) || 0))); this.persist(); return { ok: true, dailyCap: st.dailyCap }; }
  /** The user clicked "Sign in": back to unknown so the next job re-detects. */
  signInRequested(id) { const st = this.state.services[id]; if (!st) return { ok: false }; st.signedIn = null; st.lastError = ""; this.persist(); return { ok: true }; }

  status() {
    const t = this.now();
    return {
      date: this.state.date,
      services: SERVICES.map((def) => {
        const st = this.state.services[def.id] ?? this.freshService(def);
        return {
          id: def.id, name: def.name, capabilities: def.capabilities, caps: st.caps ?? capsFor(def),
          enabled: st.enabled !== false, signedIn: st.signedIn ?? null,
          dailyCount: st.dailyCount ?? 0, dailyCap: st.dailyCap ?? DEFAULT_CAP,
          cooldownUntil: st.cooldownUntil ?? 0, cooldownActive: (st.cooldownUntil ?? 0) > t,
          lastError: st.lastError ?? "",
        };
      }),
      totals: { ...this.state.totals, keptOutTokens: Math.round((this.state.totals?.codeResponseChars ?? 0) / 4) },
    };
  }

  askText(prompt, opts = {}) { return this.runJob({ capability: "text", prompt, ...opts }); }
  askCode(prompt, opts = {}) { return this.runJob({ capability: "code", prompt, ...opts }); }
  runImage(prompt, opts = {}) { return this.runJob({ capability: "image", prompt, ...opts }); }
}

module.exports = { WebPool, SERVICES, DEFAULT_CAP, COOLDOWN_MS };
