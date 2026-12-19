// Patch V8 (KetCode 5.14.10) — Task List, turn-limit UI, compaction badge, Settings hygiene.
// The card is React; all of its logic lives in src/tasklist.mjs, so it is tested here.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  emptyState, fromLedger, fromTaskPlan, applyEvent, progress, groups, glyph,
  statusLabel, canResume, isEmpty, isBig, shouldShowCard, workers, parseCompaction,
  TURN_PRESETS, msToMinutes, minutesToMs, hydrate, settleWorkers,
} from "../src/tasklist.mjs";

const readSrc = (f) => fs.readFileSync(path.join(process.cwd(), f), "utf8");

const LEDGER = {
  goal: "add the task list",
  status: "paused",
  planSource: "cloud",
  updatedAt: "2026-12-14T16:00:00.000Z",
  steps: [
    { id: "s1", description: "read the renderer", status: "verified", files: ["src/app.jsx"] },
    { id: "s2", description: "build the card", status: "in_progress", files: ["src/TaskList.jsx", "src/tasklist.mjs"] },
    { id: "s3", description: "run the tests", status: "pending", files: [] },
    { id: "s4", description: "broke it", status: "failed", error: "node --check failed" },
  ],
};

describe("V8 Task List: ledger hydration", () => {
  it("hydrates a paused ledger with its verified steps and files", () => {
    const s = fromLedger(LEDGER);
    expect(s.goal).toBe("add the task list");
    expect(s.status).toBe("paused");
    expect(s.steps.map((x) => x.status)).toEqual(["verified", "running", "pending", "failed"]);
    expect(s.steps[1].files).toEqual(["src/TaskList.jsx", "src/tasklist.mjs"]);
    expect(canResume(s)).toBe(true);
    expect(isEmpty(s)).toBe(false);
  });

  it("never throws on a missing or broken ledger", () => {
    for (const bad of [null, undefined, {}, { steps: "nope" }, 42]) {
      const s = fromLedger(bad);
      expect(isEmpty(s)).toBe(true);
      expect(s.steps).toEqual([]);
      expect(progress(s).pct).toBe(0);
    }
  });

  it("maps the chat task_plan statuses onto the card statuses", () => {
    const s = fromTaskPlan([
      { id: 1, title: "one", status: "done" },
      { id: 2, title: "two", status: "in_progress" },
      { id: 3, title: "three", status: "blocked", note: "no access" },
    ], "goal");
    expect(s.steps.map((x) => x.status)).toEqual(["verified", "running", "failed"]);
    expect(s.steps[2].note).toBe("no access");
  });
});

describe("V8 Task List: progress, phases, labels", () => {
  it("counts verified steps for the bar and the ratio", () => {
    expect(progress(fromLedger(LEDGER))).toMatchObject({ total: 4, verified: 1, failed: 1, running: 1, pct: 25, label: "1 / 4" });
  });

  it("groups by phase in a fixed order and leaves unknown phases last", () => {
    const s = { ...emptyState(), steps: ["verify", "execute", "plan", "odd", "workers"].map((ph, i) => ({ id: String(i), title: ph, status: "pending", phase: ph, files: [] })) };
    expect(groups(s).map((g) => g.phase)).toEqual(["plan", "execute", "verify", "workers", "odd"]);
  });

  it("uses the requested glyphs and headline labels", () => {
    expect(["pending", "running", "verified", "paused", "failed"].map(glyph)).toEqual(["○", "◐", "✓", "⏸", "✕"]);
    expect(statusLabel({ status: "complete" })).toBe("Verified");
    expect(statusLabel({ status: "paused" })).toBe("Paused");
    expect(statusLabel({ status: "failed" })).toBe("Failed");
    expect(statusLabel({ status: "running" })).toBe("Running");
    expect(statusLabel({ status: "idle" })).toBe("Idle");
  });
});

describe("V8 Task List: live events", () => {
  it("turns an autonomous note into a step status change", () => {
    let s = fromLedger(LEDGER);
    s = applyEvent(s, { autonomous: { note: "step s3 verified" } });
    expect(s.steps.find((x) => x.id === "s3").status).toBe("verified");
    s = applyEvent(s, { autonomous: { note: "step s2 FAILED after bounded retries" } });
    expect(s.steps.find((x) => x.id === "s2").status).toBe("failed");
    s = applyEvent(s, { autonomous: { note: "step s4 attempt 1/3 failed: boom" } });
    expect(s.steps.find((x) => x.id === "s4").status).toBe("running");
  });

  it("follows the run status from the closing note", () => {
    let s = fromLedger(LEDGER);
    s = applyEvent(s, { autonomous: { note: "step budget reached (1); pausing - re-run the same goal to resume" } });
    expect(s.status).toBe("paused");
    s = applyEvent(s, { autonomous: { note: "run complete: 4/4 verified" } });
    expect(s.status).toBe("complete");
    expect(statusLabel(s)).toBe("Verified");
  });

  it("maps an orchestrator loop event straight onto the steps", () => {
    const s = applyEvent(emptyState(), { orchestrator: { goal: "fix the build", status: "running", stage: "review", now: "reviewing", plan: [
      { id: "p1", title: "delegate", state: "done", files: ["electron/agent.cjs"] },
      { id: "p2", title: "review", state: "running" },
      { id: "p3", title: "verify", state: "failed" },
    ] } });
    expect(s.goal).toBe("fix the build");
    expect(s.status).toBe("running");
    expect(s.steps.map((x) => x.status)).toEqual(["verified", "running", "failed"]);
    expect(s.steps[0].files).toEqual(["electron/agent.cjs"]);
  });

  it("adds and updates sub-agent rows under their own phase", () => {
    let s = emptyState();
    s = applyEvent(s, { subagent: { id: "w1", role: "worker", task: "edit app.jsx", state: "running" } });
    expect(s.steps).toHaveLength(1);
    expect(s.steps[0].phase).toBe("workers");
    s = applyEvent(s, { subagent: { id: "w1", role: "worker", task: "edit app.jsx", state: "done" } });
    expect(s.steps).toHaveLength(1);
    expect(s.steps[0].status).toBe("verified");
  });

  it("shows a worker in the presence strip only while it runs", () => {
    let s = emptyState();
    s = applyEvent(s, { tool: { id: "t1", name: "web_consult", state: "running" } });
    expect(workers(s).map((w) => w.title)).toEqual(["web AI"]);
    s = applyEvent(s, { tool: { id: "t1", name: "web_consult", state: "done", result: { ok: true } } });
    expect(workers(s)).toEqual([]);
    s = applyEvent(s, { tool: { id: "t2", name: "spawn_subagents", state: "running" } });
    expect(workers(s).map((w) => w.title)).toEqual(["helpers"]);
    expect(isEmpty(emptyState())).toBe(true);
  });

  it("replaces the plan from a task_plan tool result and ignores other events", () => {
    const s = applyEvent(emptyState(), { tool: { name: "task_plan", result: { items: [{ id: "1", title: "only", status: "pending" }] } } });
    expect(s.steps).toHaveLength(1);
    const same = emptyState();
    expect(applyEvent(same, { token: "hello" })).toBe(same);
    expect(applyEvent(same, null)).toBe(same);
  });
});

describe("V8 compaction badge", () => {
  it("reads the real reduction from the compaction note", () => {
    expect(parseCompaction("Compaction complete: 45000 -> 30000 tokens (33.3% reduction)")).toEqual({ from: 45000, to: 30000, saved: 15000, pct: 33 });
  });

  it("ignores a skipped or prune-only pass (no fake badge)", () => {
    expect(parseCompaction("Compaction skipped: maximum 2 compactions per turn reached (anti-loop guard)")).toBeNull();
    expect(parseCompaction("Stage 1 prune only: old tool outputs truncated")).toBeNull();
    expect(parseCompaction("Compaction aborted: token reduction 5.0% < 20% (anti-loop guard)")).toBeNull();
    expect(parseCompaction(undefined)).toBeNull();
  });

  it("is wired into the renderer and reset for every turn", () => {
    const src = readSrc("src/app.jsx");
    expect(src).toContain("parseCompaction");
    expect(src).toContain('className="ctx-badge"');
    expect(src).toContain("Compacted ");
    expect((src.match(/setCompacts\(\{ n: 0/g) ?? []).length).toBeGreaterThan(0);
  });
});

describe("V8 Settings: turn-limit control and schema hygiene", () => {
  it("offers Unlimited (0) plus quick presets and converts minutes to milliseconds", () => {
    expect(TURN_PRESETS[0]).toEqual({ label: "Unlimited (0)", ms: 0 });
    expect(TURN_PRESETS.map((p) => p.ms)).toEqual([0, 300000, 1800000, 7200000]);
    expect(msToMinutes(0)).toBe(0);
    expect(msToMinutes(1800000)).toBe(30);
    expect(minutesToMs(0)).toBe(0);
    expect(minutesToMs("45")).toBe(45 * 60000);
    expect(minutesToMs(0.2)).toBe(60000);      // never below one minute
    expect(minutesToMs(99999)).toBe(86400000); // clamped to the schema maximum
  });

  it("the UI writes the real key and the dead controls are gone", () => {
    const src = readSrc("src/settings.jsx");
    expect(src).toContain("pipeline.turnTimeoutMs");
    expect(src).toContain("TURN_PRESETS");
    expect(src).toContain('"Agent"');
    for (const dead of ["Renderer self-test", "localStorage.clear()", "Delete all", "label=\"Memory\""]) {
      expect(src).not.toContain(dead);
    }
  });

  it("every key the Settings UI writes exists in the schema", () => {
    const src = readSrc("src/settings.jsx");
    const schema = readSrc("electron/settings.cjs");
    const keys = [...src.matchAll(/patchKey\("([a-zA-Z0-9_.]+)"/g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(10);
    const missing = [...new Set(keys)].filter((k) => !new RegExp(`\\b${k.split(".").pop()}\\s*:`).test(schema));
    expect(missing).toEqual([]);
  });

  it("the card is docked above the composer, not floating over the chat", () => {
    const app = readSrc("src/app.jsx");
    expect(app.indexOf("<TaskList")).toBeLessThan(app.indexOf('<div className="composer">'));
    expect(app).toContain("onPause={pauseTask}");
    const css = readSrc("src/app.css");
    expect(css).toContain(".taskcard.docked");
    expect(css).not.toContain(".taskcard{position:absolute");
  });

  it("the ledger IPC stays read-only", () => {
    const main = readSrc("electron/main.cjs");
    const at = main.indexOf('ipcMain.handle("tasks:current"');
    expect(at).toBeGreaterThan(-1);
    const block = main.slice(at, at + 500);
    expect(block).toContain("readFileSync");
    expect(block).not.toContain("writeFileSync");
    expect(readSrc("electron/preload.cjs")).toContain('ipcRenderer.invoke("tasks:current")');
  });
});


describe("V8 fixes (5.14.11): the card in the real app", () => {
  it("the orchestrator loop feeds the card (done -> Verified, stopped -> Stopped)", () => {
    let s = applyEvent(emptyState(), { orchestrator: { goal: "g", status: "running", plan: [{ id: "a", title: "x", state: "running" }] } });
    expect(s.status).toBe("running");
    s = applyEvent(s, { orchestrator: { status: "done", stage: "done", plan: [{ id: "a", title: "x", state: "done" }] } });
    expect(s.status).toBe("complete");
    expect(statusLabel(s)).toBe("Verified");
    s = applyEvent(s, { orchestrator: { status: "stopped", stage: "stopped", plan: [{ id: "a", title: "x", state: "done" }] } });
    expect(s.status).toBe("stopped");
    expect(statusLabel(s)).toBe("Stopped");
    expect(statusLabel({ status: "aborted" })).toBe("Stopped");
    expect(statusLabel({ status: "planning" })).toBe("Running");
    const app = readSrc("src/app.jsx");
    expect(app).toContain("TL.applyEvent(s2, e)");
    expect(app).toContain('orch && orch.status === "running"');
  });

  it("hydrate adopts a NEWER ledger, keeps workers, and ignores an older/equal one", () => {
    const base = fromLedger(LEDGER);
    const withWorker = { ...base, workers: [{ id: "w1", title: "web AI", status: "running" }] };
    const newer = { ...LEDGER, status: "running", updatedAt: new Date((base.at || Date.now()) + 60000).toISOString(),
      steps: LEDGER.steps.map((x, i) => (i === 2 ? { ...x, status: "verified" } : x)) };
    const next = hydrate(withWorker, newer);
    expect(next.status).toBe("running");
    expect(next.steps[2].status).toBe("verified");
    expect(next.workers).toHaveLength(1);                       // the live worker strip survives the poll
    expect(hydrate(base, LEDGER)).toBe(base);                   // same file: no re-render
    expect(hydrate(base, { ...LEDGER, updatedAt: new Date((base.at || Date.now()) - 600000).toISOString() })).toBe(base);
    expect(hydrate(base, null)).toBe(base);
    expect(hydrate(emptyState(), LEDGER)).toMatchObject({ status: "paused", goal: LEDGER.goal });
    const app = readSrc("src/app.jsx");
    expect(app).toContain("TL.hydrate(prev, r.ledger)");        // the 5 s poll really updates the card now
  });

  it("a finished turn settles every running worker (no stuck spinner)", () => {
    const s = applyEvent(emptyState(), { tool: { id: "t1", name: "web_consult", state: "running" } });
    expect(workers(s)).toHaveLength(1);
    const done = settleWorkers(s);
    expect(workers(done)).toHaveLength(0);
    expect(settleWorkers(done)).toBe(done);
    expect(readSrc("src/app.jsx")).toContain("TL.settleWorkers(s2)");
  });

  it("duplicate step ids never collide as React keys", () => {
    const s = fromLedger({ goal: "g", steps: [{ id: "x", description: "a", status: "pending" }, { id: "x", description: "b", status: "pending" }] });
    expect(s.steps.map((x) => x.id)).toEqual(["x", "x#2"]);
    const o = applyEvent(emptyState(), { orchestrator: { status: "running", plan: [{ id: "p", title: "a", state: "pending" }, { id: "p", title: "b", state: "pending" }] } });
    expect(new Set(o.steps.map((x) => x.id)).size).toBe(2);
  });

  it("a step with a missing or null files field cannot crash the card", () => {
    const t = readSrc("src/TaskList.jsx");
    // compact card has no file pills; assert no unguarded s.files access anywhere
    expect(t).not.toMatch(/s\.files/);
    expect(t).toContain('"Task"');
  });

  it("the docked card really stacks above the composer (column, same width, not a row)", () => {
    const css = readSrc("src/app.css");
    const wrap = css.match(/\.composer-wrap\{[^}]+\}/)[0];
    expect(wrap).toContain("flex-direction:column");
    expect(css).toContain(".taskcard.docked{width:min(784px,100%)");
    const app = readSrc("src/app.jsx");
    expect(app.indexOf("<TaskList")).toBeLessThan(app.indexOf('<div className="composer">'));
  });

  it("the card shows only for a big task in chat, and the strip hides by the same gate", () => {
    const small = fromTaskPlan([{ id: 1, title: "one", status: "done" }], "g");
    const big = fromTaskPlan([
      { id: 1, title: "a", status: "done" },
      { id: 2, title: "b", status: "pending" },
    ], "g");
    const opts = (showTasks, inChat) => ({ showTasks, inChat });
    expect(isBig(small)).toBe(false);
    expect(isBig(big)).toBe(true);
    expect(shouldShowCard(big, opts(true, true))).toBe(true);
    expect(shouldShowCard(big, opts(false, true))).toBe(false);
    expect(shouldShowCard(big, opts(true, false))).toBe(false);
    expect(shouldShowCard(small, opts(true, true))).toBe(false);
    expect(shouldShowCard(emptyState(), opts(true, true))).toBe(false);
    // app.jsx wires BOTH the card and the strip to that one gate (no double plan,
    // and no plan hidden in every mode)
    const app = readSrc("src/app.jsx");
    const gate = "TL.shouldShowCard(tasks, { showTasks, inChat: mode === 0 })";
    expect(app).toContain(`{${gate} ? (`);
    expect(app).toMatch(/<TaskList/);
    expect(app).toContain(`orch && !${gate}`);
  });
});
