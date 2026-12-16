// Patch V6 (V5.14.9) regression tests.
// Task 1: no hidden 5-minute turn cap (settings.pipeline.turnTimeoutMs, 0 = unlimited).
// Task 2: web_consult reads the answer from the DOM when no Copy button can be clicked.
// Task 3: web/sub-agent failures are recoverable; an autonomous run PAUSES and RESUMES.
// Task 4: snapshot folders are not collected by Vitest (config-level, checked separately).
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { turnLimitMs, turnLimitLabel, withRecoveryHint } = require("../electron/agent.cjs");
const { Settings, defaults } = require("../electron/settings.cjs");
const { WebConsult } = require("../electron/webconsult.cjs");
const autonomous = require("../electron/autonomous.cjs");

function tmpDir(prefix = "ket-v6-") { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

describe("Task 1: one turn's wall-clock limit is settings-driven", () => {
  it("defaults to 0 (no limit) in settings", () => {
    expect(defaults().pipeline.turnTimeoutMs).toBe(0);
  });

  it("reads the limit from the Settings store and from a plain object", () => {
    const dir = tmpDir();
    const store = new Settings(dir);
    expect(turnLimitMs(store)).toBe(0);
    store.setKey("pipeline.turnTimeoutMs", 120000);
    expect(turnLimitMs(store)).toBe(120000);
    expect(turnLimitMs({ pipeline: { turnTimeoutMs: 30000 } })).toBe(30000);
    expect(turnLimitMs(undefined)).toBe(0);
    expect(turnLimitMs({ pipeline: { turnTimeoutMs: -5 } })).toBe(0);
    expect(turnLimitMs({ pipeline: { turnTimeoutMs: "90000" } })).toBe(90000);
  });

  it("keeps turnTimeoutMs in the schema (a save can never strip it) and clamps it", () => {
    const dir = tmpDir();
    const store = new Settings(dir);
    store.set({ pipeline: { turnTimeoutMs: 600000 } });
    const reloaded = new Settings(dir);
    expect(reloaded.get().pipeline.turnTimeoutMs).toBe(600000);
    reloaded.set({ pipeline: { turnTimeoutMs: -1000 } });
    expect(reloaded.get().pipeline.turnTimeoutMs).toBe(0);
    reloaded.set({ pipeline: { turnTimeoutMs: 10 ** 12 } });
    expect(reloaded.get().pipeline.turnTimeoutMs).toBe(86400000);
  });

  it("labels the cap for the error message and has no 5-minute hard code left", () => {
    expect(turnLimitLabel(300000)).toBe("5 min");
    expect(turnLimitLabel(45000)).toBe("45 s");
    expect(turnLimitLabel(0)).toBe("no");
    const src = fs.readFileSync(path.join(process.cwd(), "electron/agent.cjs"), "utf8");
    expect(src).not.toContain("Date.now() + 300000");
    expect(src).toContain("turnLimitMs(settings)");
  });
});

describe("Task 3a: a failed web AI / sub-agent is recoverable, not fatal", () => {
  it("adds a local-work hint to a failed web_consult", () => {
    const r = withRecoveryHint({ name: "web_consult" }, { ok: false, reason: "no new answer" });
    expect(r.recoverable).toBe(true);
    expect(r.nextStep).toMatch(/local tools/i);
    expect(r.reason).toBe("no new answer");
  });

  it("leaves successes, other tools and empty results untouched", () => {
    expect(withRecoveryHint({ name: "web_consult" }, { ok: true, answer: "x" })).toEqual({ ok: true, answer: "x" });
    expect(withRecoveryHint({ name: "read_file" }, { ok: false, error: "x" })).toEqual({ ok: false, error: "x" });
    expect(withRecoveryHint({ name: "spawn_subagents" }, null)).toBeNull();
  });
});

describe("Task 2: web_consult falls back to the page text when there is no Copy button", () => {
  it("returns the last answer's rendered text instead of failing", async () => {
    const dir = tmpDir();
    const clip = { readText: () => "user clipboard", writeText: () => {}, readImage: () => null };
    const vc = new WebConsult(dir, { clipboard: clip });
    const calls = [];
    const wc = {
      session: null,
      getURL: () => "https://gemini.google.com/app",
      executeJavaScript: async (code) => {
        calls.push(code.includes("KET-COPYREAD-DOM") ? "dom" : "find");
        if (code.includes("KET-COPYREAD-DOM")) {
          return JSON.stringify({ count: 2, stop: false, text: "THE REAL ANSWER FROM THE PAGE" });
        }
        // the new-answer probe: a response exists, no Copy button is visible anywhere
        return JSON.stringify({ found: false, count: 2, mr: 2, aria: ["Share", "More"], cands: 0, visCands: 0, text: "THE REAL ANSWER FROM THE PAGE" });
      },
    };
    const r = await vc.copyReadAnswer({}, wc, { id: "gemini", name: "Gemini", responses: ["model-response"] }, { sels: ["model-response"], baseline: 0, btnWaitMs: 700 });
    expect(r.ok).toBe(true);
    expect(r.via).toBe("dom");
    expect(r.text).toBe("THE REAL ANSWER FROM THE PAGE");
    expect(calls).toContain("dom");
  }, 20000);

  it("still fails loudly when the page has no new answer either", async () => {
    const dir = tmpDir();
    const vc = new WebConsult(dir, { clipboard: { readText: () => "", writeText: () => {}, readImage: () => null } });
    const wc = {
      session: null,
      executeJavaScript: async () => JSON.stringify({ found: false, count: 1, mr: 0, stop: false, text: "" }),
    };
    const r = await vc.copyReadAnswer({}, wc, { id: "gemini", name: "Gemini", responses: ["model-response"] }, { sels: ["model-response"], baseline: 1, btnWaitMs: 500 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/Copy button|baseline/i);
  }, 20000);
});

describe("Task 3b: the autonomous loop pauses on its step budget and resumes", () => {
  it("writes status 'paused' (not 'failed') and resumes without redoing verified steps", async () => {
    const root = tmpDir("ket-auto-");
    const plan = [
      { id: "s1", description: "step one", files: [] },
      { id: "s2", description: "step two", files: [] },
      { id: "s3", description: "step three", files: [] },
    ];
    const ran = [];
    const execute = (step) => { ran.push(step.id); return { ok: true }; };

    const first = await autonomous.runAutonomousTask("build the thing", { rootDir: root, plan, execute, stepBudget: 1, critic: false });
    expect(first.status).toBe("paused");
    expect(first.paused).toBe(true);
    expect(first.ok).toBe(false);
    expect(first.remaining).toBe(2);
    expect(ran).toEqual(["s1"]);
    const ledger = JSON.parse(fs.readFileSync(path.join(root, ".ket", "current-plan.json"), "utf8"));
    expect(ledger.status).toBe("paused");

    const second = await autonomous.runAutonomousTask("build the thing", { rootDir: root, execute, stepBudget: 5, critic: false });
    expect(second.resumed).toBe(true);
    expect(second.status).toBe("complete");
    expect(second.ok).toBe(true);
    expect(ran).toEqual(["s1", "s2", "s3"]); // s1 was NOT executed again
  }, 20000);

  it("a complete run is not resumed (a new run plans again)", async () => {
    const root = tmpDir("ket-auto2-");
    const plan = [{ id: "s1", description: "only step", files: [] }];
    const first = await autonomous.runAutonomousTask("goal x", { rootDir: root, plan, execute: () => ({ ok: true }), critic: false });
    expect(first.status).toBe("complete");
    const second = await autonomous.runAutonomousTask("goal x", { rootDir: root, plan, execute: () => ({ ok: true }), critic: false });
    expect(second.resumed).toBe(false);
    expect(second.status).toBe("complete");
  }, 20000);
});
