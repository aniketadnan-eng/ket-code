// KetCode V6.0 — PATCH 3 tests: bounded scout & critic cloud workers.
// Spec TASK 3 coverage: parallel scout execution with one failing/slow worker + one
// healthy worker (Promise.allSettled resilience), depth=1 enforcement, the deterministic
// `node --check` gate BEFORE any cloud critic call, critic structured-JSON parsing, and
// the malformed-JSON / cloud-down fallbacks. callProvider is injected — no real network,
// no dangling timers (the slow worker honors the abort signal like the spec's 25 s hang).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const req = (f) => require(path.join(__dirname, "..", "electron", f));
const { runSubagents, runCriticReview, SCOUT_MAX_CHARS, WORKER_DEPTH } = req("subagents.cjs");
const { CircuitBreaker } = req("cloud-pool.cjs");

const ENTRY = (id) => ({ id, name: id, url: `http://${id}.invalid/v1`, protocol: "openai", model: "test-model", apiKey: "" });
const okResult = (text) => ({ text, toolCalls: [], stop: "stop" });
const freshBreaker = () => new CircuitBreaker({ cooldownMs: 60000, now: () => 1000 });

/** Simulates the spec's 25 s hang without a 25 s test: resolves late unless aborted first. */
const hangingProvider = (resolveText = "late answer that arrives eventually") => async (e, taskSpec, o) =>
  new Promise((res2, rej) => {
    const timer = setTimeout(() => res2(okResult(resolveText)), 5000);
    o.signal?.addEventListener("abort", () => { clearTimeout(timer); rej(Object.assign(new Error("aborted"), { aborted: true })); }, { once: true });
  });

let tmp;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v6-subagents-"));
  fs.writeFileSync(path.join(tmp, "alpha.js"), "function alpha(x) {\r\n  return x + 1;\r\n}\r\nclass Beta {}\r\nconst gamma = (y) => y * 2;\r\n");
  fs.writeFileSync(path.join(tmp, "broken.js"), "function oops( {\r\n"); // deliberate syntax error for the gate test
});
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe("PATCH 3 — scout & critic bounded cloud workers", () => {
  it("exports the spec surface: runSubagents, runCriticReview, depth strictly 1, scout cap 1,200 chars", () => {
    expect(typeof runSubagents).toBe("function");
    expect(typeof runCriticReview).toBe("function");
    expect(WORKER_DEPTH).toBe(1);
    expect(SCOUT_MAX_CHARS).toBe(1200);
  });

  it("depth=2 is rejected without spawning anything — sub-agents can NEVER spawn sub-agents", async () => {
    let called = false;
    const res = await runSubagents(
      [{ kind: "scout", task: "t", files: ["alpha.js"], depth: 2 }],
      { entries: [ENTRY("a")], rootDir: tmp, breaker: freshBreaker(), callProvider: async () => { called = true; return okResult("x".repeat(30)); } },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/depth/i);
    expect(called).toBe(false); // nothing was dispatched before the rejection
  });

  it("parallel scouts survive one slow/failing worker: failover to the healthy one, batch stays ok", async () => {
    const events = [];
    const res = await runSubagents(
      [
        { kind: "scout", task: "find alpha", files: ["alpha.js"] },
        { kind: "scout", task: "find beta", files: ["alpha.js"] },
      ],
      {
        entries: [ENTRY("slow"), ENTRY("healthy")],
        rootDir: tmp,
        breaker: freshBreaker(),
        timeoutMs: 100, // scales the spec's stall window; logic under test is identical
        emit: (e) => events.push(e),
        callProvider: async (e, taskSpec, o) => {
          if (e.id === "slow") return hangingProvider()(e, taskSpec, o); // hangs until dispatch's hard timeout aborts it
          return okResult(`SCOUT: function alpha at alpha.js:1 returns x+1; class Beta at alpha.js:3; const gamma arrow at alpha.js:4.`);
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(res.agents).toHaveLength(2);
    for (const a of res.agents) {
      expect(a.role).toBe("scout");
      expect(a.failed).toBeUndefined();
      expect(a.local).toBeFalsy(); // served by the healthy cloud worker, not the local fallback
      expect(a.provider).toBe("healthy");
      expect(a.report.length).toBeGreaterThan(20);
    }
    // Both scouts emitted running -> done (UI contract untouched by V6).
    expect(events.some((e) => e.subagent?.state === "running")).toBe(true);
    expect(events.filter((e) => e.subagent?.state === "done")).toHaveLength(2);
  });

  it("all cloud workers dead -> deterministic LOCAL fallback report, batch still ok (fallback guarantee)", async () => {
    const res = await runSubagents(
      [{ kind: "scout", task: "map alpha.js", files: ["alpha.js"] }],
      {
        entries: [ENTRY("dead")],
        rootDir: tmp,
        breaker: freshBreaker(),
        callProvider: async () => { throw Object.assign(new Error("HTTP 429 rate limited"), { status: 429 }); },
      },
    );
    expect(res.ok).toBe(true);
    const [a] = res.agents;
    expect(a.role).toBe("scout");
    expect(a.local).toBe(true); // local symbol extraction took over
    expect(a.report).toMatch(/alpha\.js:1 alpha/); // function alpha(x)
    expect(a.report).toMatch(/alpha\.js:4 Beta/);  // class Beta {}
    expect(a.report).toMatch(/alpha\.js:5 gamma/); // const gamma = (y) => …
    expect(a.cloudNote).toMatch(/429/);
  });

  it("scout report is hard-capped at <= 1,200 chars even when the cloud worker rambles", async () => {
    const res = await runSubagents(
      [{ kind: "scout", task: "cap test", files: ["alpha.js"] }],
      {
        entries: [ENTRY("rambler")],
        rootDir: tmp,
        breaker: freshBreaker(),
        callProvider: async () => okResult("blah ".repeat(2000)), // 10,000 chars of noise
      },
    );
    const [a] = res.agents;
    expect(a.local).toBeFalsy();
    expect(a.report.length).toBeLessThanOrEqual(SCOUT_MAX_CHARS + 20);
  });

  it("critic: empty diff returns PASS locally WITHOUT spending a cloud call", async () => {
    let called = false;
    const r = await runCriticReview("goal", "", { rootDir: tmp, entries: [ENTRY("c")], breaker: freshBreaker(), callProvider: async () => { called = true; return okResult("x".repeat(30)); } });
    expect(r.verdict).toBe("PASS");
    expect(r.local).toBe(true);
    expect(called).toBe(false);
  });

  it("critic gate: `node --check` runs BEFORE the cloud — a file that doesn't parse never reaches a cloud call", async () => {
    let called = false;
    const diff = [
      "diff --git a/broken.js b/broken.js",
      "--- a/broken.js",
      "+++ b/broken.js",
      "+function oops( {",
    ].join("\n");
    const r = await runCriticReview("check syntax", diff, {
      rootDir: tmp, entries: [ENTRY("c")], breaker: freshBreaker(),
      callProvider: async () => { called = true; return okResult('{"verdict":"PASS","issues":[]}'); },
    });
    expect(called).toBe(false); // deterministic gate short-circuits the cloud critic
    expect(r.verdict).toBe("FAIL");
    expect(r.gate).toBe("node --check");
    expect(r.local).toBe(true);
    expect(r.issues[0].file).toBe("broken.js");
    expect(r.issues[0].severity).toBe("error");
  });

  it("critic parses the structured JSON verdict { verdict, issues } from a healthy cloud worker", async () => {
    const captured = [];
    const r = await runCriticReview("review the diff", "+++ b/alpha.js\n+const z = 1;\n", {
      rootDir: tmp, entries: [ENTRY("c")], breaker: freshBreaker(),
      callProvider: async (e, taskSpec) => {
        captured.push(String(taskSpec.prompt ?? ""));
        return okResult('{"verdict":"PASS","issues":[{"file":"alpha.js","line":1,"severity":"info","fix":"no action needed"}]}');
      },
    });
    expect(r.verdict).toBe("PASS");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ file: "alpha.js", line: 1, severity: "info" });
    // Critic sees ONLY the goal + diff — never the whole repo.
    expect(captured[0]).toMatch(/alpha\.js/);
    expect(captured[0].length).toBeLessThan(12000);
  });

  it("critic malformed JSON is a conservative FAIL — never a silent PASS", async () => {
    const r = await runCriticReview("review", "+++ b/alpha.js\n+const z = 1;\n", {
      rootDir: tmp, entries: [ENTRY("c")], breaker: freshBreaker(),
      callProvider: async () => okResult("Sorry, I cannot review this diff right now. Please try again later."), // valid reply, no JSON
    });
    expect(r.verdict).toBe("FAIL");
    expect(r.parseError).toMatch(/malformed JSON/i);
  });

  it("critic cloud-down: deterministic gate result with local:true (local orchestrator reviews semantics)", async () => {
    const r = await runCriticReview("review", "+++ b/alpha.js\n+const z = 1;\n", {
      rootDir: tmp, entries: [ENTRY("c")], breaker: freshBreaker(),
      callProvider: async () => { throw Object.assign(new Error("HTTP 503 cold boot"), { status: 503 }); },
    });
    expect(r.verdict).toBe("PASS"); // gate passed, cloud unavailable -> local takes over
    expect(r.local).toBe(true);
    expect(r.note).toMatch(/cloud critic unavailable/);
  });

  it("kind:\"critic\" inside runSubagents produces the legacy agent shape with a CRITIC report", async () => {
    const res = await runSubagents(
      [{ kind: "critic", goal: "check the change", diff: "+++ b/alpha.js\n+const z = 1;\n" }],
      {
        entries: [ENTRY("c")], rootDir: tmp, breaker: freshBreaker(),
        callProvider: async () => okResult('{"verdict":"FAIL","issues":[{"file":"alpha.js","line":1,"severity":"warning","fix":"guard z"}]}'),
      },
    );
    expect(res.ok).toBe(true);
    const [a] = res.agents;
    expect(a.role).toBe("critic");
    expect(a.report).toMatch(/^CRITIC FAIL/);
    expect(a.critic.verdict).toBe("FAIL");
  });

  it("guardrail: a pure-legacy call never enters the V6 path", async () => {
    // Legacy shape (no kind) must route to the UNCHANGED V5.14.7 engine — with an empty
    // provider list it answers "No model available" and the scout/critic machinery is
    // never touched (callProvider would throw if it were called).
    let called = false;
    const res = await runSubagents([{ task: "legacy-shaped task", role: "Analyst" }], {
      ctx: {}, entries: [], rootDir: tmp, breaker: freshBreaker(),
      callProvider: async () => { called = true; throw new Error("must not be called for legacy routing"); },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/No model available/);
    expect(called).toBe(false);
  });
});