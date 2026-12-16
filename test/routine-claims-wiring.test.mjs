import { describe, it, expect } from "vitest";
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const mainPath = require.resolve("../electron/main.cjs");
const providers = require("../electron/providers.cjs");

describe("Patch D3c: routine:claimJudge & routine:claimApply wiring (source-level)", () => {
  it("providers.complete is exported as a function", () => {
    expect(typeof providers.complete).toBe("function");
  });

  it("routine:claimJudge does not reference undeclared `providers` and uses inline require", () => {
    const src = fs.readFileSync(mainPath, "utf8");
    const start = src.indexOf('ipcMain.handle("routine:claimJudge"');
    const end = src.indexOf('ipcMain.handle("routine:claimApply"');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const judgeBlock = src.slice(start, end);
    // Must not contain bare `providers.complete`
    expect(judgeBlock).not.toMatch(/(?<![./"'])providers\.complete/);
    // Must use inline require("./providers.cjs").complete
    expect(judgeBlock).toContain('require("./providers.cjs").complete');
  });

  it("all module-scope dependencies used by routine:claimJudge and routine:claimApply are declared in main.cjs", () => {
    const src = fs.readFileSync(mainPath, "utf8");
    // Check module-scope declarations for ipcMain and stores
    expect(src).toMatch(/\bipcMain\b.*=\s*require\(["']electron["']\)/s);
    expect(src).toMatch(/\blet\s+stores\b/);
    // Check inline requires inside routine:claimJudge
    const start = src.indexOf('ipcMain.handle("routine:claimJudge"');
    const end = src.indexOf('ipcMain.handle("routine:claimApply"');
    const judgeBlock = src.slice(start, end);
    expect(judgeBlock).toContain('require("./routineclaims.cjs")');
    expect(judgeBlock).toContain('require("./routine.cjs")');
  });
});
