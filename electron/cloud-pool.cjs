// KetCode V6 - resilient multi-provider cloud pool.
// Cloud workers are UNTRUSTED: they never touch disk or run tools, and every reply must pass the
// deterministic validator below. Hardening rules:
//   - 3 consecutive real failures (5xx / network / timeout / bad output) trip a provider's breaker
//     for 15 s, then it gets one probe. HTTP 429 NEVER trips it: the call is retried with
//     exponential backoff + jitter, then the walk moves on.
//   - Each provider has a concurrency gate (maxConcurrent 2, 350 ms stagger between starts), so
//     parallel workers queue instead of colliding on single-connection endpoints.
//   - When every cloud worker fails and opts.local is set, the task runs on the LOCAL Qwen4
//     (PolyStrata, 127.0.0.1:8080). Without opts.local the result is { fallbackToLocal: true }.
"use strict";
const lib = require("./providers.cjs");

// Same default local entry the adapters and the keystore seed use (electron/local-model.cjs).
const { DEFAULT_LOCAL_ENTRY: LOCAL_ENTRY, isLocalModelEntry } = require("./local-model.cjs");

const DEFAULTS = {
  timeoutMs: 60000,
  breakerCooldownMs: 15000,
  failureThreshold: 3,
  maxConcurrent: 2,
  staggerMs: 350,
  rateLimitRetries: 2,
  backoffBaseMs: 500,
  backoffMaxMs: 8000,
  minTextChars: 20,
  maxProvidersTried: 8,
};

const LAZY_PATTERNS = [/\/\/\s*\.\.\.\s*(rest|existing|unchanged)/i, /\/\*\s*\.\.\.\s*\*\//];
const RATE_LIMIT_RE = /\b429\b|rate.?limit|credits? exhausted/i;
const FENCE_RE = /```/g;
const OPEN_RE = /\{/g;
const CLOSE_RE = /\}/g;

const keyOf = (entry) => String(entry?.id ?? entry?.name ?? entry?.url ?? "unknown");
const isRateLimited = (e) => e?.status === 429 || RATE_LIMIT_RE.test(String(e?.message ?? ""));
const nameOf = (entry) => String(entry.name ?? entry.id ?? entry.url ?? "provider");

/** Exponential backoff with jitter: min(max, base * 2^attempt) scaled into [0.5, 1.0]. */
function backoffMs(attempt, base = DEFAULTS.backoffBaseMs, max = DEFAULTS.backoffMaxMs, random = Math.random) {
  return Math.round(Math.min(max, base * 2 ** attempt) * (0.5 + 0.5 * random()));
}

function sleepMs(ms, signal) {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) { resolve(); return; }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener?.("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

/** Per-provider consecutive-failure tracker (closed -> open at failureThreshold, probe after cooldown). */
class CircuitBreaker {
  constructor(opts = {}) {
    this.failureThreshold = Math.max(1, Number(opts.failureThreshold) || DEFAULTS.failureThreshold);
    this.cooldownMs = Math.max(0, Number(opts.cooldownMs ?? DEFAULTS.breakerCooldownMs));
    this.now = typeof opts.now === "function" ? opts.now : Date.now;
    this.states = new Map(); // key -> { failures, openUntil }
  }
  key(entry) { return keyOf(entry); }
  isAvailable(entry) {
    const st = this.states.get(keyOf(entry));
    if (!st || st.openUntil === 0) return true;
    if (this.now() >= st.openUntil) { st.failures = 0; st.openUntil = 0; return true; } // cooled: probe
    return false;
  }
  recordFailure(entry) {
    const k = keyOf(entry);
    const st = this.states.get(k) ?? { failures: 0, openUntil: 0 };
    st.failures += 1;
    if (st.failures >= this.failureThreshold) st.openUntil = this.now() + this.cooldownMs;
    this.states.set(k, st);
  }
  recordSuccess(entry) { this.states.set(keyOf(entry), { failures: 0, openUntil: 0 }); }
  stateOf(entry) {
    const st = this.states.get(keyOf(entry));
    return !st || st.openUntil === 0 || this.now() >= st.openUntil ? "closed" : "open";
  }
  reset() { this.states.clear(); }
}

/** Concurrency semaphore + start stagger. An idle gate starts immediately; further starts are
 *  spaced staggerMs apart, and at most maxConcurrent calls run at once (the rest queue FIFO). */
class Gate {
  constructor({ maxConcurrent = DEFAULTS.maxConcurrent, staggerMs = DEFAULTS.staggerMs, sleep = sleepMs, now = Date.now } = {}) {
    this.max = Math.max(1, maxConcurrent);
    this.staggerMs = Math.max(0, staggerMs);
    this.sleep = sleep;
    this.now = now;
    this.active = 0;
    this.waiters = [];
    this.nextStart = 0;
  }
  async acquire() {
    const idle = this.active === 0 && !this.waiters.length;
    if (this.active >= this.max) await new Promise((r) => this.waiters.push(r)); // slot handed over by release()
    else this.active += 1;
    const t = this.now();
    const startAt = idle ? t : Math.max(t, this.nextStart);
    this.nextStart = startAt + this.staggerMs;
    if (startAt > t) await this.sleep(startAt - t);
  }
  release() { const w = this.waiters.shift(); if (w) w(); else this.active -= 1; }
  async run(fn) {
    await this.acquire();
    try { return await fn(); } finally { this.release(); }
  }
}

const sharedBreaker = new CircuitBreaker();
const sharedGates = new Map();

function gateFor(entry, opts = {}) {
  const gates = opts.gates ?? sharedGates;
  const k = keyOf(entry);
  let g = gates.get(k);
  if (!g) { g = new Gate(opts.gate ?? {}); gates.set(k, g); }
  return g;
}

/** Run fn under the provider's concurrency gate (used by the sub-agent runtime too). */
function withGate(entry, fn, opts = {}) { return gateFor(entry, opts).run(fn); }

/** STRICT deterministic output validator. Returns { ok: true } | { ok: false, reason }. */
function validateWorkerOutput(res, taskSpec = {}) {
  const isObj = res && typeof res === "object";
  const text = typeof res === "string" ? res : String(res?.text ?? "");
  if (isObj && res.empty === true && !(res.toolCalls ?? []).length) return { ok: false, reason: "empty reply (stream produced nothing)" };
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, reason: "empty reply" };
  const kind = String(taskSpec.kind ?? "code").toLowerCase();
  if ((kind === "code" || kind === "analysis") && trimmed.length < DEFAULTS.minTextChars) {
    return { ok: false, reason: `too short (${trimmed.length} < ${DEFAULTS.minTextChars} chars) for a ${kind} task` };
  }
  if (isObj && res.stop === "length") return { ok: false, reason: "stopped at max_tokens — output is truncated" };
  for (const re of LAZY_PATTERNS) if (re.test(text)) return { ok: false, reason: `lazy placeholder matched ${re}` };
  if ((text.match(FENCE_RE) || []).length % 2 === 1) return { ok: false, reason: "unclosed code block (truncated mid-fence)" };
  const open = (text.match(OPEN_RE) || []).length;
  const close = (text.match(CLOSE_RE) || []).length;
  if (open !== close) return { ok: false, reason: `unbalanced braces (${open} '{' vs ${close} '}') — truncated output` };
  return { ok: true };
}

/** Hard timeout: settles once, aborts the underlying call, mirrors the caller's signal so a user
 *  Stop is never mistaken for a provider failure. */
function withHardTimeout(fn, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const ac = new AbortController();
    let done = false;
    const finish = (settle, arg) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      settle(arg);
    };
    const timer = setTimeout(() => {
      ac.abort();
      finish(reject, Object.assign(new Error(`cloud worker timed out after ${Math.round(timeoutMs / 1000)} s`), { timedOut: true }));
    }, timeoutMs);
    const onAbort = () => finish(reject, Object.assign(new Error("Request aborted"), { aborted: true }));
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    Promise.resolve().then(() => fn(ac.signal)).then((v) => finish(resolve, v), (e) => finish(reject, e));
  });
}

/** Default transport: ONE non-streaming completion, messages only - never tools. */
async function defaultCallProvider(entry, taskSpec, { signal, timeoutMs } = {}) {
  const messages = Array.isArray(taskSpec.messages) && taskSpec.messages.length
    ? taskSpec.messages
    : [{ role: "user", text: String(taskSpec.prompt ?? taskSpec.goal ?? "") }];
  // `local` is what providers.cjs uses to decide sampling keys + the personal-context guard, so
  // a localhost proxy in this pool is never mistaken for the user's own engine.
  const cfg = { url: entry.url, protocol: entry.protocol, model: entry.model, apiKey: entry.apiKey, local: isLocalModelEntry(entry), messages, maxTokens: Number(taskSpec.maxTokens) || 4096 };
  if (taskSpec.temperature !== undefined) cfg.temperature = taskSpec.temperature;
  return lib.complete(cfg, { signal, timeoutMs });
}

/**
 * Walk the providers in order. Per provider: skip while its breaker is open, run under its
 * concurrency gate with a hard timeout, retry ONLY rate limits (backoff + jitter, breaker
 * untouched), count every other failure toward the breaker, validate strictly, fail over.
 * Resolves { ok: true, provider, result } on the first healthy worker. If all fail and
 * opts.local (an entry, or true for the default PolyStrata entry) is set, the local model gets
 * the task ({ ok: true, local: true, ... }); otherwise { ok: false, fallbackToLocal: true, reason }.
 * opts: { breaker, timeoutMs, callProvider, signal, onEvent, local, sleep, random, gates, gate }.
 */
async function dispatchWorkerTask(taskSpec, providers, opts = {}) {
  const timeoutMs = Math.max(1, Number(opts.timeoutMs) || DEFAULTS.timeoutMs);
  const breaker = opts.breaker ?? sharedBreaker;
  const callProvider = opts.callProvider ?? defaultCallProvider;
  const sleep = opts.sleep ?? sleepMs;
  const random = opts.random ?? Math.random;
  const onEvent = opts.onEvent;
  const note = (text) => onEvent?.({ stage: "cloud-pool", note: text });
  const list = (Array.isArray(providers) ? providers : []).filter(Boolean).slice(0, DEFAULTS.maxProvidersTried);
  let lastReason = list.length ? "no provider attempted" : "no cloud providers configured";

  for (const entry of list) {
    const name = nameOf(entry);
    if (!breaker.isAvailable(entry)) {
      lastReason = `${name}: circuit open (tripped earlier, cooling down)`;
      note(`${name} is down — skipping until its breaker cools`);
      continue;
    }
    const gate = gateFor(entry, opts);
    // Claude multi-account: try each saved key for this provider before moving on.
    const accountKeys = (Array.isArray(entry.accounts) ? entry.accounts : []).filter((a) => a && a.apiKey);
    const candidates = accountKeys.length
      ? accountKeys.map((a) => ({ ...entry, apiKey: a.apiKey, accountId: a.id, accountName: a.name }))
      : [entry];
    for (let ci = 0; ci < candidates.length; ci += 1) {
      const candidate = candidates[ci];
      const acctLabel = candidate.accountName ? `${name} (${candidate.accountName})` : name;
      let res = null;
      let rateLimited = false;
      for (let attempt = 0; ; attempt += 1) {
        try {
          res = await gate.run(() => withHardTimeout((sig) => callProvider(candidate, taskSpec, { signal: sig, timeoutMs }), timeoutMs, opts.signal));
          break;
        } catch (e) {
          if (opts.signal?.aborted) throw e; // user Stop propagates, never a provider failure
          if (isRateLimited(e)) {
            if (attempt < DEFAULTS.rateLimitRetries) {
              note(`${acctLabel} rate limited - backing off (retry ${attempt + 1}/${DEFAULTS.rateLimitRetries})`);
              await sleep(backoffMs(attempt, DEFAULTS.backoffBaseMs, DEFAULTS.backoffMaxMs, random), opts.signal);
              continue;
            }
            rateLimited = true;
            lastReason = `${acctLabel}: ${e?.message ?? e} (rate limited, breaker untouched)`;
            note(`${acctLabel} still rate limited${ci < candidates.length - 1 ? " - switching account" : " - next provider"}`);
          } else {
            breaker.recordFailure(entry);
            lastReason = `${acctLabel}: ${e?.message ?? e}`;
            note(`${acctLabel} failed (${e?.message ?? e}) - next provider`);
          }
          break;
        }
      }
      if (!res) {
        if (rateLimited && ci < candidates.length - 1) continue;
        break;
      }
      const v = validateWorkerOutput(res, taskSpec);
      if (!v.ok) {
        breaker.recordFailure(entry);
        lastReason = `${acctLabel}: ${v.reason}`;
        note(`${acctLabel} output rejected (${v.reason}) - next provider`);
        break;
      }
      breaker.recordSuccess(entry);
      return { ok: true, provider: entry.id ?? name, result: res };
    }
  }

  const local = opts.local === true ? LOCAL_ENTRY : opts.local;
  if (local && !list.some((e) => e.url === local.url)) {
    note(`all cloud workers failed (${lastReason}) — running on local ${local.model ?? "model"}`);
    try {
      const res = await withHardTimeout((sig) => callProvider(local, taskSpec, { signal: sig, timeoutMs }), timeoutMs, opts.signal);
      const v = validateWorkerOutput(res, taskSpec);
      if (v.ok) return { ok: true, local: true, provider: local.id ?? "local", result: res, cloudNote: lastReason };
      lastReason = `${lastReason}; local: ${v.reason}`;
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      lastReason = `${lastReason}; local: ${e?.message ?? e}`;
    }
  }
  return { ok: false, fallbackToLocal: true, reason: lastReason };
}

/** Clear the shared breaker and gates (app restart / test isolation). */
function resetPool() { sharedBreaker.reset(); sharedGates.clear(); }

module.exports = { dispatchWorkerTask, validateWorkerOutput, CircuitBreaker, Gate, DEFAULTS, LAZY_PATTERNS, LOCAL_ENTRY, defaultCallProvider, withGate, gateFor, backoffMs, isRateLimited, resetPool };
