// KetCode V5.14.8 - orchestrator loop, sub-agent result contract and frontier fallback.
// Fake providers only: no network, no model, no disk writes.
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const orch = require("../electron/orchestrator.cjs");
const selfedit = require("../electron/selfedit.cjs");

describe("orchestrator: one loop, plan -> delegate -> review -> advise -> next round", () => {
  it("folds the advice into the next plan and stops when the local review accepts", async () => {
    const plans = [];
    const stages = [];
    const deps = {
      emit: (e) => { if (e && e.orchestrator) stages.push(e.orchestrator.stage); },
      plan: ({ round, advice, changed }) => {
        plans.push({ round, advice, changed });
        if (round === 1) return { tasks: [{ id: "a", title: "write greet", files: ["src/greet.js"] }] };
        return { done: true, summary: "the advice was applied" };
      },
      delegate: () => [{ id: "a", report: "updated src/greet.js", files: ["src/greet.js"], diff: "+export function greet(){ return 1; }", ran: [] }],
      review: () => ({ done: false, note: "no null guard yet" }),
      advise: () => ({ ok: true, service: "chatgpt", points: ["src/greet.js: guard a null name"], failures: [] }),
    };
    const o = orch.createOrchestrator({ deps, maxRounds: 3 });
    const r = await o.run("add greet");
    expect(r.status).toBe("done");
    expect(r.rounds).toBe(2);
    expect(plans.length).toBe(2);
    expect(plans[1].advice).toEqual(["src/greet.js: guard a null name"]);
    expect(r.changed).toEqual(["src/greet.js"]);
    expect(stages).toContain("delegate");
    expect(stages).toContain("review");
    expect(stages).toContain("advise");
    expect(r.reason).toBe("the advice was applied");
  });

  it("sends the produced code itself to the frontier AI, not a description", async () => {
    let seen = null;
    const deps = {
      plan: ({ round }) => (round === 1 ? { tasks: [{ id: "a", title: "edit", files: ["x.js"] }] } : { done: true }),
      delegate: () => [{ id: "a", report: "edited x.js", files: ["x.js"], diff: "const UNIQUE_MARKER = 42;", ran: [] }],
      review: () => ({ done: false }),
      advise: (args) => { seen = args; return { ok: false, points: [], failures: [] }; },
    };
    const o = orch.createOrchestrator({ deps, maxRounds: 2 });
    await o.run("edit x.js");
    expect(seen).toBeTruthy();
    expect(String(seen.code)).toContain("UNIQUE_MARKER");
    expect(seen.changed).toEqual(["x.js"]);
  });

  it("marks a sub-agent report that claims a write with no evidence", async () => {
    const deps = {
      plan: ({ round }) => (round === 1 ? { tasks: [{ id: "a", title: "edit", files: ["y.js"] }] } : { done: true }),
      delegate: () => [{ id: "a", report: "I saved y.js with the fix, all tests passed" }],
      review: () => ({ done: true, note: "looks fine" }),
    };
    const o = orch.createOrchestrator({ deps, maxRounds: 2 });
    const r = await o.run("fix y.js");
    const kinds = r.history.map((h) => h.kind);
    expect(kinds).toContain("fabrication");
    expect(r.changed).toEqual([]);
  });

  it("stops the whole tree when the signal is already aborted", async () => {
    const ctl = new AbortController();
    ctl.abort();
    let planned = 0;
    const deps = { plan: () => { planned += 1; return { tasks: [] }; } };
    const o = orch.createOrchestrator({ deps, maxRounds: 2, signal: ctl.signal });
    const r = await o.run("do work");
    expect(r.status).toBe("stopped");
    expect(planned).toBe(0);
  });

  it("stop() aborts a running loop and its sub-agents", async () => {
    let gotSignal = null;
    const deps = {
      plan: () => ({ tasks: [{ id: "a", title: "edit", files: ["z.js"] }] }),
      delegate: ({ signal }) => new Promise((resolve) => {
        gotSignal = signal;
        signal.addEventListener("abort", () => resolve([{ id: "a", failed: "aborted" }]));
      }),
      review: () => ({ done: true }),
    };
    const o = orch.createOrchestrator({ deps, maxRounds: 2 });
    const p = o.run("edit z.js");
    await new Promise((r) => setTimeout(r, 5));
    expect(gotSignal && gotSignal.aborted).toBe(false);
    o.stop();
    const r = await p;
    expect(gotSignal.aborted).toBe(true);
    expect(r.status).toBe("stopped");
  });

  it("rolls back when the verification fails", async () => {
    let rolledBack = [];
    const deps = {
      plan: ({ round }) => (round === 1 ? { tasks: [{ id: "a", title: "edit", files: ["w.js"] }] } : { done: true }),
      delegate: () => [{ id: "a", report: "edited w.js", files: ["w.js"], diff: "- x\n+ y", ran: [] }],
      review: () => ({ done: false }),
      verify: () => ({ ok: false, reason: "the test suite failed" }),
      rollback: ({ files }) => { rolledBack = files; },
    };
    const o = orch.createOrchestrator({ deps, maxRounds: 2 });
    const r = await o.run("edit w.js");
    expect(r.status).toBe("failed");
    expect(String(r.reason)).toContain("rolled back");
    expect(rolledBack).toEqual(["w.js"]);
  });

  it("stops at the round limit with a stated reason", async () => {
    const deps = {
      plan: () => ({ tasks: [{ id: "a", title: "edit", files: ["q.js"] }] }),
      delegate: () => [{ id: "a", report: "no change", files: [], ran: [] }],
      review: () => ({ done: false }),
      advise: () => ({ ok: false, points: [], failures: [{ service: "gemini", reason: "login wall" }] }),
    };
    const o = orch.createOrchestrator({ deps, maxRounds: 2 });
    const r = await o.run("edit q.js");
    expect(r.status).toBe("stopped");
    expect(r.reason).toContain("round limit");
    expect(r.history.map((h) => h.kind)).toContain("advice-failed");
  });

  it("runs two tasks with different files in one batch and two tasks with the same file in two", () => {
    const a = orch.normTask({ id: "a", files: ["one.js"] }, 0);
    const b = orch.normTask({ id: "b", files: ["two.js"] }, 1);
    const c = orch.normTask({ id: "c", files: ["one.js"] }, 2);
    const batches = orch.planBatches([a, b, c]);
    expect(batches.length).toBe(2);
    expect(batches[0].map((t) => t.id)).toEqual(["a", "b"]);
    expect(batches[1].map((t) => t.id)).toEqual(["c"]);
  });
});

describe("frontier advice", () => {
  it("parses numbered, dashed and plain-sentence answers", () => {
    expect(orch.parseAdvice("1. add a null guard in greet.js\n2) cache the model list")).toEqual(["add a null guard in greet.js", "cache the model list"]);
    expect(orch.parseAdvice("- use const where the value never changes")).toEqual(["use const where the value never changes"]);
    expect(orch.parseAdvice("Nothing to change")).toEqual([]);
  });

  it("falls back to the next web AI when the first one fails", async () => {
    const tried = [];
    const ask = async (service) => {
      tried.push(service);
      if (service === "gemini") return { ok: false, reason: "selector not found" };
      return { ok: true, service, answer: "1. src/a.js: hoist the loop" };
    };
    const r = await orch.adviseWithFrontier({ goal: "g", code: "x", changed: ["src/a.js"], services: ["gemini", "chatgpt"], ask });
    expect(tried).toEqual(["gemini", "chatgpt"]);
    expect(r.ok).toBe(true);
    expect(r.service).toBe("chatgpt");
    expect(r.points).toEqual(["src/a.js: hoist the loop"]);
    expect(r.failures[0].service).toBe("gemini");
  });

  it("reports every web AI failure without throwing", async () => {
    const r = await orch.adviseWithFrontier({ goal: "g", code: "x", ask: async () => { throw new Error("network down"); } });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("every web AI failed");
    expect(r.failures.length).toBe(2);
  });
});

describe("safe self-edit", () => {
  it("snapshots a file and restores it on rollback", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ket-selfedit-"));
    const file = path.join(root, "target.cjs");
    fs.writeFileSync(file, "const a = 1;\n");
    const snap = selfedit.snapshot(["target.cjs"], { rootDir: root, storeDir: path.join(root, ".safe") });
    expect(snap.ok).toBe(true);
    fs.writeFileSync(file, "const a = 2;\n");
    const back = selfedit.rollback(snap, { rootDir: root });
    expect(back.ok).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("const a = 1;\n");
  });

  it("removes a file that did not exist before the edit", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ket-selfedit2-"));
    const snap = selfedit.snapshot(["new.cjs"], { rootDir: root, storeDir: path.join(root, ".safe") });
    fs.writeFileSync(path.join(root, "new.cjs"), "x\n");
    const back = selfedit.rollback(snap, { rootDir: root });
    expect(back.removed).toEqual(["new.cjs"]);
    expect(fs.existsSync(path.join(root, "new.cjs"))).toBe(false);
  });

  it("refuses a path that escapes the project", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ket-selfedit3-"));
    expect(selfedit.relSafe(root, "../outside.cjs")).toBe(null);
  });

  it("fails the gate on a syntax error and passes a clean file", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ket-selfedit4-"));
    fs.writeFileSync(path.join(root, "bad.cjs"), "function ( {\n");
    fs.writeFileSync(path.join(root, "good.cjs"), "const a = 1;\n");
    const bad = selfedit.verifyChanges({ files: ["bad.cjs"], rootDir: root, checks: ["syntax"] });
    expect(bad.ok).toBe(false);
    expect(bad.reason).toContain("syntax");
    const good = selfedit.verifyChanges({ files: ["good.cjs"], rootDir: root, checks: ["syntax"] });
    expect(good.ok).toBe(true);
  });
});
