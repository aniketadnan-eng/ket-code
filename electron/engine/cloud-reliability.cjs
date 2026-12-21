"use strict";

/**
 * Cloud / OmniRoute reliability helpers:
 * - Error classification (429 / 5xx / network retryable; 400 / 401 / 403 non-retryable)
 * - Retry-After header parsing + exponential backoff (1s, 2s; max 2 retries)
 * - Tiny circuit breaker: 3 consecutive failures -> open for 60s, then half-open probe
 * - One-shot malformed tool-call JSON repair validation
 */

const RETRY_DELAYS_MS = Object.freeze([1000, 2000]);
const MAX_CLOUD_RETRIES = 2;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 60_000;
const HEALTH_WINDOW = 10;

function extractStatus(errOrRes) {
  if (!errOrRes) return null;
  const raw = errOrRes.status ?? errOrRes.httpStatus ?? errOrRes.statusCode ?? errOrRes.response?.status ?? null;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 100 && n <= 599) return Math.floor(n);
  const msg = String(errOrRes.message || errOrRes.error || errOrRes.text || "");
  const m = /\b(400|401|403|404|408|429|500|502|503|504)\b/.exec(msg);
  return m ? Number(m[1]) : null;
}

function parseRetryAfterMs(errOrRes, now = Date.now()) {
  const headers = errOrRes?.headers || errOrRes?.response?.headers || null;
  let val = errOrRes?.retryAfter ?? errOrRes?.retry_after ?? null;
  if (val == null && headers) {
    if (typeof headers.get === "function") val = headers.get("retry-after");
    else val = headers["retry-after"] ?? headers["Retry-After"] ?? null;
  }
  if (val == null || val === "") return null;
  const sec = Number(val);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(30_000, Math.round(sec * 1000));
  const dateMs = Date.parse(String(val));
  if (Number.isFinite(dateMs)) return Math.min(30_000, Math.max(0, dateMs - now));
  return null;
}

function classifyCloudError(errOrRes) {
  const status = extractStatus(errOrRes);
  const msg = String(errOrRes?.message || (typeof errOrRes?.error === "string" ? errOrRes.error : "") || errOrRes?.text || "");
  const code = String(errOrRes?.code || "").toUpperCase();

  if (status === 400 || status === 401 || status === 403 || status === 404) {
    return { retryable: false, status, kind: status === 400 ? "bad_request" : status === 404 ? "not_found" : "auth" };
  }
  if (status === 429) {
    return { retryable: true, status, kind: "rate_limit", retryAfterMs: parseRetryAfterMs(errOrRes) };
  }
  if (status === 408 || (status !== null && status >= 500 && status <= 599)) {
    return { retryable: true, status, kind: status === 408 ? "timeout" : "server_error", retryAfterMs: parseRetryAfterMs(errOrRes) };
  }
  if (
    /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR/.test(code) ||
    /network|fetch failed|socket hang up|timeout|timed out|ECONNRESET|ECONNREFUSED|rate.?limit/i.test(msg)
  ) {
    return { retryable: true, status, kind: "network", retryAfterMs: parseRetryAfterMs(errOrRes) };
  }
  return { retryable: false, status, kind: "unknown" };
}

function backoffDelayMs(attemptIndex, retryAfterMs = null, delays = RETRY_DELAYS_MS) {
  if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) return retryAfterMs;
  return delays[Math.min(attemptIndex, delays.length - 1)] ?? 2000;
}

function createCloudHealth({
  failureThreshold = CIRCUIT_FAILURE_THRESHOLD,
  cooldownMs = CIRCUIT_COOLDOWN_MS,
  windowSize = HEALTH_WINDOW,
  now = () => Date.now(),
} = {}) {
  const results = [];
  let consecutiveFailures = 0;
  let openUntil = 0;

  return {
    recordSuccess() {
      consecutiveFailures = 0;
      openUntil = 0;
      results.push({ ok: true, ts: now() });
      if (results.length > windowSize) results.shift();
    },
    recordFailure(reason = "") {
      consecutiveFailures += 1;
      const ts = now();
      results.push({ ok: false, ts, reason: String(reason || "").slice(0, 200) });
      if (results.length > windowSize) results.shift();
      if (consecutiveFailures >= failureThreshold) {
        openUntil = ts + cooldownMs;
      }
    },
    isOpen() {
      if (!openUntil) return false;
      if (now() >= openUntil) {
        // Cooldown expired: allow one probe call (half-open).
        return false;
      }
      return true;
    },
    snapshot() {
      const t = now();
      const open = Boolean(openUntil && t < openUntil);
      return {
        open,
        consecutiveFailures,
        openUntil,
        retryInMs: open ? Math.max(0, openUntil - t) : 0,
        recent: results.slice(),
      };
    },
    reset() {
      results.length = 0;
      consecutiveFailures = 0;
      openUntil = 0;
    },
  };
}

/** Shared process-wide cloud health state. */
const defaultCloudHealth = createCloudHealth();

/**
 * Call a cloud function with bounded retries on 429 / 5xx / network errors.
 * Non-retryable errors (400/401/403) return/throw immediately.
 */
async function callCloudWithRetry(fn, {
  maxRetries = MAX_CLOUD_RETRIES,
  delays = RETRY_DELAYS_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  signal = null,
  onRetry = null,
} = {}) {
  let lastErr = null;
  let lastRes = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) {
      const abortErr = new Error("aborted");
      abortErr.aborted = true;
      throw abortErr;
    }
    try {
      const res = await fn(attempt);
      if (!res || !res.error) return { result: res, retries: attempt, ok: true };
      const cls = classifyCloudError(res);
      lastRes = res;
      lastErr = null;
      if (!cls.retryable || attempt >= maxRetries) {
        return { result: res, retries: attempt, ok: false, classification: cls };
      }
      const waitMs = backoffDelayMs(attempt, cls.retryAfterMs, delays);
      if (typeof onRetry === "function") onRetry({ attempt: attempt + 1, waitMs, classification: cls });
      await sleep(waitMs);
    } catch (err) {
      if (err?.aborted || err?.name === "AbortError" || signal?.aborted) throw err;
      const cls = classifyCloudError(err);
      lastErr = err;
      lastRes = null;
      if (!cls.retryable || attempt >= maxRetries) {
        return { error: err, retries: attempt, ok: false, classification: cls };
      }
      const waitMs = backoffDelayMs(attempt, cls.retryAfterMs, delays);
      if (typeof onRetry === "function") onRetry({ attempt: attempt + 1, waitMs, classification: cls });
      await sleep(waitMs);
    }
  }
  return { result: lastRes, error: lastErr, retries: maxRetries, ok: false };
}

/**
 * Inspect normalized toolCalls for malformed JSON args (signaled by `{ _raw: ... }`).
 * Returns { valid: boolean, malformed: Array<{name, raw}> }.
 */
function checkToolCallArgs(toolCalls) {
  const list = Array.isArray(toolCalls) ? toolCalls : [];
  const malformed = [];
  for (const tc of list) {
    if (!tc || typeof tc !== "object") continue;
    if (tc.args && typeof tc.args === "object" && Object.prototype.hasOwnProperty.call(tc.args, "_raw") && Object.keys(tc.args).length === 1) {
      malformed.push({ name: String(tc.name || "tool"), raw: String(tc.args._raw || "").slice(0, 200) });
    }
  }
  return { valid: malformed.length === 0, malformed };
}

module.exports = {
  RETRY_DELAYS_MS,
  MAX_CLOUD_RETRIES,
  CIRCUIT_FAILURE_THRESHOLD,
  CIRCUIT_COOLDOWN_MS,
  classifyCloudError,
  parseRetryAfterMs,
  backoffDelayMs,
  createCloudHealth,
  defaultCloudHealth,
  callCloudWithRetry,
  checkToolCallArgs,
};
