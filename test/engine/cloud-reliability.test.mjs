import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  classifyCloudError,
  parseRetryAfterMs,
  createCloudHealth,
  callCloudWithRetry,
  checkToolCallArgs,
} = require("../../electron/engine/cloud-reliability.cjs");

describe("cloud-reliability.cjs", () => {
  it("classifies 429/5xx/network as retryable and 400/401/403 as non-retryable", () => {
    expect(classifyCloudError({ status: 429 }).retryable).toBe(true);
    expect(classifyCloudError({ status: 503 }).retryable).toBe(true);
    expect(classifyCloudError(new Error("fetch failed ECONNRESET")).retryable).toBe(true);
    expect(classifyCloudError({ status: 400 }).retryable).toBe(false);
    expect(classifyCloudError({ status: 401 }).retryable).toBe(false);
    expect(classifyCloudError({ status: 403 }).retryable).toBe(false);
  });

  it("parses Retry-After seconds header", () => {
    expect(parseRetryAfterMs({ headers: { "retry-after": "3" } })).toBe(3000);
    expect(parseRetryAfterMs({ headers: { get: (k) => (k === "retry-after" ? "2" : null) } })).toBe(2000);
  });

  it("retries 429 then succeeds, does not retry 400, and stops after 2 retries on 500", async () => {
    const waits = [];
    let n = 0;
    const ok = await callCloudWithRetry(async () => {
      n += 1;
      if (n === 1) return { error: "rate limited", status: 429, headers: { "retry-after": "1" } };
      return { text: "ok" };
    }, { sleep: async (ms) => waits.push(ms), delays: [10, 20] });
    expect(ok.ok).toBe(true);
    expect(n).toBe(2);
    expect(waits).toEqual([1000]);

    let badCalls = 0;
    const bad = await callCloudWithRetry(async () => {
      badCalls += 1;
      return { error: "bad request", status: 400 };
    }, { sleep: async () => {} });
    expect(bad.ok).toBe(false);
    expect(badCalls).toBe(1);

    let fiveCalls = 0;
    const five = await callCloudWithRetry(async () => {
      fiveCalls += 1;
      return { error: "boom", status: 500 };
    }, { sleep: async () => {}, delays: [1, 2] });
    expect(five.ok).toBe(false);
    expect(fiveCalls).toBe(3); // 1 initial + 2 retries
  });

  it("opens circuit breaker after 3 failures and half-opens after cooldown", () => {
    let t = 1000;
    const h = createCloudHealth({ failureThreshold: 3, cooldownMs: 60_000, now: () => t });
    expect(h.isOpen()).toBe(false);
    h.recordFailure("500");
    h.recordFailure("500");
    expect(h.isOpen()).toBe(false);
    h.recordFailure("500");
    expect(h.isOpen()).toBe(true);
    t += 59_999;
    expect(h.isOpen()).toBe(true);
    t += 1;
    expect(h.isOpen()).toBe(false);
    h.recordSuccess();
    expect(h.snapshot().consecutiveFailures).toBe(0);
  });

  it("detects malformed tool-call JSON args", () => {
    expect(checkToolCallArgs([{ name: "read_file", args: { path: "a.js" } }]).valid).toBe(true);
    const bad = checkToolCallArgs([{ name: "edit_file", args: { _raw: "{bad" } }]);
    expect(bad.valid).toBe(false);
    expect(bad.malformed[0].name).toBe("edit_file");
  });
});
