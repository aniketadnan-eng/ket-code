import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const subagents = require("../electron/subagents.cjs");
const breakers = require("../electron/breakers.cjs");
describe("Patch V3", () => {
  it("wraps lowercase get-childitem for cmd.exe", () => {
    expect(subagents.wrapPowerShell("get-childitem src", "win32")).toMatch(/^powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand /);
  });
  it("tracks filesRead in contractOf and digest", () => {
    const c = subagents.contractOf([{ name: "read_file", args: { path: "src/app.jsx" }, result: { ok: true } }]);
    expect(c.filesRead).toEqual(["src/app.jsx"]);
    expect(subagents.digest([{ role: "Reviewer", task: "audit", report: "ok", ...c }])).toContain("files read: src/app.jsx");
  });
  it("catches fake full-codebase read claims and bailouts", () => {
    expect(breakers.checkPostToolTruth("Read all 15 files in src/", { mode: "auto", toolResults: [{ name: "read_file", args: { path: "src/markdown.js" }, result: { ok: true } }] })?.guard).toBe("TRUTH_READ");
    expect(breakers.checkUnplannedBailout("Want me to do that now?", { mode: "auto", toolResults: [] })).toMatch(/REJECTED/);
  });
  it("loads agent.cjs without safeArgs TDZ", () => {
    const agent = require("../electron/agent.cjs");
    expect(typeof agent.runTurn).toBe("function");
  });
});