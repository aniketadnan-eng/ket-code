import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";

describe("eval harness smoke test", () => {
  it("runs all 20 fixture tasks cleanly in --mock mode", () => {
    const out = execFileSync(process.execPath, [path.resolve("eval/run.mjs"), "--mock"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(out).toContain("20/20 passed");
    const m = /Saved JSON:\s*(.+\.json)/.exec(out);
    if (m && fs.existsSync(m[1])) fs.rmSync(m[1], { force: true });
  });
});
