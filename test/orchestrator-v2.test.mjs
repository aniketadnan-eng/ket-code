import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = new URL("..", import.meta.url);
const orch = require("../electron/orchestrator.cjs");
const {
  createOrchestrator, planBatches, parseAdvice, codeFromResults, findFabrication,
  askWithTimeout, adviseWithFrontier, STAGES,
} = orch;

function deps(over = {}) {
  const calls = { verify: 0, rollback: 0, planSignal: null, verifyFiles: [], applySignal: false };
  const base = {
    plan: async () => ({ tasks: [{ title: "do it", files: ["a.js"] }] }),
    delegate: async () => [{ id: "t1", role: "Coder", report: "done", files: ["a.js"] }],
    review: async () => ({ done: false, note: "" }),
    advise: async () => ({ ok: false, points: [], reason: "no web AI" }),
    verify: async () => ({ ok: true }),
    emit: () => {},
  };
  return { calls, deps: { ...base, ...over } };
}

describe("ORCH-01: DONE always verifies, and rolls back when verify fails", () => {
  it("verifies before finishing when review says done", async () => {
    const s = deps({ review: async () => ({ done: true, note: "ok" }) });
    const verify = s.deps.verify;
    s.deps.verify = async (a) => { s.calls.verify += 1; return verify(a); };
    const r = await createOrchestrator({ deps: s.deps }).run("goal");
    expect(r.status).toBe(STAGES.DONE);
    expect(s.calls.verify).toBe(1);
  });

  it("fails and rolls back when verify fails on the done path", async () => {
    const s = deps({ review: async () => ({ done: true }), verify: async () => ({ ok: false, reason: "bad" }) });
    const rollback = vi.fn(async () => ({ ok: true }));
    s.deps.rollback = rollback;
    const r = await createOrchestrator({ deps: s.deps }).run("goal");
    expect(r.status).toBe(STAGES.FAILED);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(r.verified).toBe(false);
  });
});

describe("ORCH-02: long advice bullets are kept and clipped", () => {
  it("keeps a 400-char bullet as one point, clipped to 300", () => {
    const long = "- " + "a".repeat(400);
    const points = parseAdvice(long);
    expect(points.length).toBe(1);
    expect(points[0].length).toBe(300);
  });
});

describe("ORCH-03: planning receives the tree signal", () => {
  it("passes an AbortSignal into plan()", async () => {
    const s = deps();
    s.deps.plan = async (a) => { s.calls.planSignal = a.signal; return { tasks: [{ title: "t", files: ["a.js"] }] }; };
    await createOrchestrator({ deps: s.deps }).run("goal");
    expect(s.calls.planSignal).toBeTruthy();
    expect(typeof s.calls.planSignal.aborted).toBe("boolean");
  });

  it("Stop aborts planning at once", async () => {
    const ctl = new AbortController();
    const plan = (a) => new Promise((_res, rej) => {
      a.signal.addEventListener("abort", () => { const e = new Error("stopped"); e.aborted = true; rej(e); });
    });
    const o = createOrchestrator({ deps: { plan, emit: () => {} }, signal: ctl.signal });
    const p = o.run("goal");
    ctl.abort();
    const r = await p;
    expect(r.status).toBe(STAGES.STOPPED);
  });
});

describe("ORCH-04: NOTHING TO CHANGE ends the loop at round 1", () => {
  it("finishes DONE after verify when advice is ok with no points", async () => {
    const s = deps({ advise: async () => ({ ok: true, service: "chatgpt", points: [] }) });
    const r = await createOrchestrator({ deps: s.deps, maxRounds: 4 }).run("goal");
    expect(r.rounds).toBe(1);
    expect(r.status).toBe(STAGES.DONE);
  });
});

describe("ORCH-05: Windows case collisions never run in parallel", () => {
  it("puts src/App.jsx and src/app.jsx in separate batches", () => {
    const batches = planBatches([
      { id: "a", files: ["src/App.jsx"] },
      { id: "b", files: ["src/app.jsx"] },
    ]);
    expect(batches.length).toBe(2);
  });

  it("still runs unrelated files together", () => {
    const batches = planBatches([
      { id: "a", files: ["src/a.jsx"] },
      { id: "b", files: ["electron/main.cjs"] },
    ]);
    expect(batches.length).toBe(1);
    expect(batches[0].length).toBe(2);
  });
});

describe("ORCH-06: the code budget is split fairly", () => {
  it("keeps task 1, 2 and 3 content in the advice prompt", () => {
    const results = [1, 2, 3].map((n) => ({
      id: "t" + n,
      files: ["f" + n + ".js"],
      code: "HEAD" + n + " " + "x".repeat(8000) + " TAIL" + n,
    }));
    const code = codeFromResults(results);
    for (const n of [1, 2, 3]) {
      expect(code).toContain("HEAD" + n);
      expect(code).toContain("TAIL" + n);
    }
    expect(code.length).toBeLessThanOrEqual(12000);
  });
});

describe("ORCH-07: a timeout aborts the per-call child signal", () => {
  it("aborts the child controller when the timeout fires", async () => {
    let child = null;
    const ask = (_service, _prompt, { signal }) => {
      child = signal;
      return new Promise(() => {}); // never answers
    };
    await expect(askWithTimeout(ask, "chatgpt", "p", { timeoutMs: 1000 })).rejects.toMatchObject({ timedOut: true });
    expect(child).toBeTruthy();
    expect(child.aborted).toBe(true);
  });
});

describe("ORCH-08: a stop is labelled stopped", () => {
  it("returns reason stopped, not 'every web AI failed'", async () => {
    const ctl = new AbortController();
    const ask = () => {
      ctl.abort();
      const e = new Error("stopped");
      e.aborted = true;
      return Promise.reject(e);
    };
    const r = await adviseWithFrontier({ goal: "g", ask, signal: ctl.signal, services: ["chatgpt"] });
    expect(r.reason).toBe("stopped");
    expect(r.ok).toBe(false);
  });
});

describe("ORCH-09: files touched by apply() are verified and rolled back", () => {
  it("merges apply().files into the changed list", async () => {
    const s = deps({
      review: async () => ({ done: false }),
      advise: async () => ({ ok: true, service: "chatgpt", points: ["fix a thing"] }),
      apply: async () => ({ files: ["b.js"] }),
      verify: async () => ({ ok: false, reason: "still broken" }),
    });
    const seen = [];
    s.deps.verify = async (a) => { seen.push(...a.files); return { ok: false, reason: "still broken" }; };
    const r = await createOrchestrator({ deps: s.deps }).run("goal");
    expect(r.changed).toContain("b.js");
    expect(seen).toContain("b.js");
    expect(r.status).toBe(STAGES.FAILED);
  });
});

describe("ORCH-10: passive prose is not a fabrication", () => {
  it("does not accuse 'who created electron/agent.cjs'", () => {
    expect(findFabrication({ report: "who created electron/agent.cjs" })).toBe(null);
  });
  it("still catches an active false write claim", () => {
    expect(findFabrication({ report: "I wrote electron/agent.cjs" })).toMatch(/file write/);
  });
  it("does not accuse a report that lists a changed file", () => {
    expect(findFabrication({ report: "I wrote main.cjs", files: ["electron/main.cjs"] })).toBe(null);
  });
});
