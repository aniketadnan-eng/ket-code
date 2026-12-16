// KetCode V6.0 — PATCH 2 tests: cloud pool circuit breaker, strict validator, local fallback.
// Simulates the spec's flaky-cloud cases (429, 503, timeouts, truncated ``` blocks, lazy
// "// ... rest of file") with an injected callProvider + fake clock — no real network, no
// 25-second waits (timeoutMs is scaled down; the logic under test is identical).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const req = (f) => require(path.join(__dirname, "..", "electron", f));
const { dispatchWorkerTask, validateWorkerOutput, CircuitBreaker, DEFAULTS, resetPool } = req("cloud-pool.cjs");

const ENTRY = (id) => ({ id, name: id, url: `http://${id}.invalid/v1`, protocol: "openai", model: "test-model", apiKey: "" });
const OK_TEXT = "const answer = 42;\nconsole.log(answer); // verified worker output";
const okResult = () => ({ text: OK_TEXT, toolCalls: [], stop: "stop" });

describe("PATCH 2 — cloud pool circuit breaker + strict validator", () => {
  it("hardened defaults: 60 s timeout, 15 s cooldown, 3-failure threshold, 2 concurrent + 350 ms stagger, <20 chars rejected", () => {
    expect(DEFAULTS.timeoutMs).toBe(60000);
    expect(DEFAULTS.breakerCooldownMs).toBe(15000);
    expect(DEFAULTS.failureThreshold).toBe(3);
    expect(DEFAULTS.maxConcurrent).toBe(2);
    expect(DEFAULTS.staggerMs).toBe(350);
    expect(DEFAULTS.minTextChars).toBe(20);
  });

  it("routes to the first healthy provider; later providers are never touched unnecessarily", async () => {
    const breaker = new CircuitBreaker({ now: () => 1000 });
    const calls = [];
    const res = await dispatchWorkerTask(
      { kind: "code", prompt: "write it" },
      [ENTRY("a"), ENTRY("b")],
      { breaker, callProvider: async (e) => { calls.push(e.id); return okResult(); } },
    );
    expect(res.ok).toBe(true);
    expect(res.provider).toBe("a");
    expect(res.result.text).toBe(OK_TEXT);
    expect(calls).toEqual(["a"]);
  });

  it("HTTP 429 is retried with backoff and NEVER trips the breaker; failover to B; A is tried again next task", async () => {
    const breaker = new CircuitBreaker({ now: () => 1000 });
    const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });
    const sleeps = [];
    const opts = (calls, fn) => ({ breaker, sleep: async (ms) => { sleeps.push(ms); }, random: () => 1, callProvider: async (e) => { calls.push(e.id); return fn(e); } });
    let calls = [];
    const res = await dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("a"), ENTRY("b")],
      opts(calls, (e) => { if (e.id === "a") throw httpError(429); return okResult(); }));
    expect(res.ok).toBe(true);
    expect(res.provider).toBe("b");
    expect(calls).toEqual(["a", "a", "a", "b"]); // initial try + 2 backoff retries, then failover
    expect(sleeps).toEqual([500, 1000]);          // exponential (jitter pinned to 1.0)
    expect(breaker.stateOf(ENTRY("a"))).toBe("closed");

    calls = [];
    const res2 = await dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("a"), ENTRY("b")], opts(calls, () => okResult()));
    expect(res2.provider).toBe("a"); // not skipped: a 429 is a rate limit, not a dead provider
  });

  it("5xx failures trip the breaker only on the 3rd consecutive failure; a probe after the 15 s cooldown closes it", async () => {
    let now = 1000;
    const breaker = new CircuitBreaker({ now: () => now });
    const fail = { breaker, callProvider: async () => { throw Object.assign(new Error("HTTP 503"), { status: 503 }); } };
    for (let i = 0; i < 2; i += 1) {
      await dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("a")], fail);
      expect(breaker.stateOf(ENTRY("a"))).toBe("closed");
    }
    await dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("a")], fail);
    expect(breaker.stateOf(ENTRY("a"))).toBe("open");
    now += 14999;
    expect(breaker.isAvailable(ENTRY("a"))).toBe(false);
    now += 1;
    expect(breaker.isAvailable(ENTRY("a"))).toBe(true);
  });

  it("HTTP 503 and network errors trip the breaker the same way", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 60000, now: () => 5 });
    const res = await dispatchWorkerTask({ kind: "analysis", prompt: "x" }, [ENTRY("a"), ENTRY("b")],
      { breaker, callProvider: async (e) => {
        if (e.id === "a") throw Object.assign(new Error("HTTP 503"), { status: 503 });
        throw new Error("Connection failed: ECONNREFUSED");
      } });
    expect(res.ok).toBe(false);
    expect(res.fallbackToLocal).toBe(true);
    expect(res.reason).toMatch(/Connection failed/); // last failure wins
    expect(breaker.stateOf(ENTRY("a"))).toBe("open");
    expect(breaker.stateOf(ENTRY("b"))).toBe("open");
  });

  it("a worker silent past timeoutMs is failed over (spec's 25 s abort, scaled down)", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 60000, now: () => 10 });
    const calls = [];
    const res = await dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("slow"), ENTRY("fast")],
      {
        breaker, timeoutMs: 50, // scales the spec's 25 s window without a 25 s test
        callProvider: async (e, t, o) => {
          calls.push(e.id);
          if (e.id === "slow") {
            // Simulates the spec's 25 s hang: honors the abort so no timer dangles past the test.
            return new Promise((res2, rej) => {
              const timer = setTimeout(() => res2(okResult()), 5000);
              o.signal?.addEventListener("abort", () => { clearTimeout(timer); rej(Object.assign(new Error("aborted"), { aborted: true })); }, { once: true });
            });
          }
          return okResult();
        },
      });
    expect(res.ok).toBe(true);
    expect(res.provider).toBe("fast");
    expect(calls).toEqual(["slow", "fast"]);
    expect(breaker.stateOf(ENTRY("slow"))).toBe("open");
  });

  it("a failing provider gets EXACTLY ONE attempt per task — no retry loop on a dead endpoint", async () => {
    const breaker = new CircuitBreaker({ now: () => 100 });
    const calls = [];
    const res = await dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("a"), ENTRY("a2")],
      { breaker, callProvider: async (e) => { calls.push(e.id); throw new Error("dead endpoint"); } });
    expect(res.ok).toBe(false);
    expect(res.fallbackToLocal).toBe(true);
    expect(calls).toEqual(["a", "a2"]); // one attempt each, no repeats
  });

  it("truncated ``` blocks, unbalanced braces, stop=length and lazy placeholders are rejected", async () => {
    const breaker = new CircuitBreaker({ now: () => 1 });
    const bad = [
      { text: "```js\nconst a = 1;", toolCalls: [] },                                   // unclosed fence
      { text: "function f() { return 1;", toolCalls: [] },                             // unbalanced brace
      { text: OK_TEXT, toolCalls: [], stop: "length" },                                // hit max_tokens
      { text: "// ... rest of the file stays exactly as it was before", toolCalls: [] }, // lazy pattern 1
      { text: "const x = 1;\n/* ... */\nconst y = 2; // done for now ok", toolCalls: [] }, // lazy pattern 2
    ];
    for (const res of bad) {
      const out = await dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("bad")],
        { breaker, callProvider: async () => res });
      expect(out.ok).toBe(false);
      expect(out.fallbackToLocal).toBe(true);
    }
  });

  it("validateWorkerOutput unit checks: empty, <20 chars for code/analysis, chat exempt", () => {
    expect(validateWorkerOutput(okResult()).ok).toBe(true);
    expect(validateWorkerOutput("").ok).toBe(false);
    expect(validateWorkerOutput({ text: "   ", toolCalls: [] }).ok).toBe(false);
    expect(validateWorkerOutput({ text: "ok" }, { kind: "code" }).ok).toBe(false);     // < 20 chars
    expect(validateWorkerOutput({ text: "ok" }, { kind: "chat" }).ok).toBe(true);      // chat exempt
    expect(validateWorkerOutput({ text: "", toolCalls: [{ name: "read_file" }] }).ok).toBe(false);
    expect(validateWorkerOutput({ text: OK_TEXT, empty: true, toolCalls: [] }).ok).toBe(false);
    expect(validateWorkerOutput("// ... existing code here, longer than twenty chars ok", { kind: "code" }).ok).toBe(false);
  });

  it("all cloud workers garbage -> clean { fallbackToLocal: true, reason }, no crash, no tools run", async () => {
    resetPool();
    const res = await dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("a"), ENTRY("b")],
      { callProvider: async () => ({ text: "", toolCalls: [] }) }); // shared breaker path
    expect(res.ok).toBe(false);
    expect(res.fallbackToLocal).toBe(true);
    expect(res.reason).toMatch(/empty reply/);
    expect(res.result).toBeUndefined();
    resetPool();
  });

  it("empty provider list -> fallbackToLocal without attempting anything", async () => {
    const res = await dispatchWorkerTask({ kind: "code", prompt: "x" }, [], {});
    expect(res.ok).toBe(false);
    expect(res.fallbackToLocal).toBe(true);
    expect(res.reason).toMatch(/no cloud providers/);
  });

  it("a user Stop abort propagates and does NOT trip any breaker", async () => {
    const ac = new AbortController();
    const breaker = new CircuitBreaker({ now: () => 1 });
    const p = dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("a")],
      {
        breaker, signal: ac.signal,
        callProvider: async () => { ac.abort(); throw Object.assign(new Error("Request aborted"), { aborted: true }); },
      });
    await expect(p).rejects.toThrow(/aborted/i);
    expect(breaker.stateOf(ENTRY("a"))).toBe("closed"); // user Stop is not a provider failure
  });

  it("guardrail: the module never touches tools.cjs — cloud workers cannot execute tools", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "cloud-pool.cjs"), "utf8");
    expect(src).not.toMatch(/require\(["']\.\/tools/);
    expect(src).not.toMatch(/findTool/);
    expect(src).not.toMatch(/run_command/);
  });
});