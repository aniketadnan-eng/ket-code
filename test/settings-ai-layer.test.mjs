// Settings that the AI layer actually reads must exist in the schema and survive a restart.
// (The orchestrator used settings.pipeline.localBudgetMs / cloudBudgetMs long before they were
// declared, so they silently always fell back to the hard-coded defaults.)
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Settings, defaults, sanitize, DEFAULTS_SPEC } = require("../electron/settings.cjs");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-sett-ai-"));

describe("AI-layer settings are real", () => {
  it("declares the pipeline defaults the engine reads", () => {
    const d = defaults();
    expect(d.pipeline.engine).toBe("v2");
    expect(d.pipeline.localBudgetMs).toBe(120000);
    expect(d.pipeline.cloudBudgetMs).toBe(90000);
    expect(d.pipeline.roles).toHaveProperty("local");
    expect(d.pipeline.roles).toHaveProperty("verifier");
  });

  it("keeps a deliberate legacy-engine switch but rejects junk (never a silent engine swap)", () => {
    expect(sanitize(DEFAULTS_SPEC, { pipeline: { engine: "legacy" } }).pipeline.engine).toBe("legacy");
    expect(sanitize(DEFAULTS_SPEC, { pipeline: { engine: "v1" } }).pipeline.engine).toBe("v2");
    expect(sanitize(DEFAULTS_SPEC, { pipeline: { engine: 42 } }).pipeline.engine).toBe("v2");
  });

  it("clamps the per-lane budgets to a usable range and persists them", () => {
    const dir = tmp();
    const s = new Settings(dir);
    s.set({ pipeline: { localBudgetMs: 5000, cloudBudgetMs: 99999999 } });
    const after = new Settings(dir).get().pipeline;
    expect(after.localBudgetMs).toBeGreaterThanOrEqual(20000);
    expect(after.cloudBudgetMs).toBeLessThanOrEqual(900000);
    s.set({ pipeline: { localBudgetMs: 300000 } });
    expect(new Settings(dir).get().pipeline.localBudgetMs).toBe(300000);
  });

  it("main.cjs reads the switch instead of hard-coding the engine", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "main.cjs"), "utf8");
    expect(src).toMatch(/pipeline\?\.engine/);
    expect(src).not.toMatch(/const useV2 = true;/);
    const orch = fs.readFileSync(path.join(__dirname, "..", "electron", "orchwiring.cjs"), "utf8");
    expect(orch).not.toMatch(/useV2/);
  });
});
