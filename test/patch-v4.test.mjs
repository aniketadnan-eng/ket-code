import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);
const selfedit = require("../electron/selfedit.cjs");
const agent = require("../electron/agent.cjs");

describe("Patch V4: 3-stage diff-grounded review", () => {
  it("computes unified diff with surrounding context from makeSafeApplier snapshot", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v4-diff-"));
    const file = path.join(dir, "sample.cjs");
    fs.writeFileSync(file, "line1\nline2\nconst x = Number(a) || null;\nline4\nline5\n");
    const safe = selfedit.makeSafeApplier({ rootDir: dir, checks: ["syntax"] });
    safe.snapshot(["sample.cjs"]);
    fs.writeFileSync(file, "line1\nline2\nconst x = Number.isFinite(Number(a)) ? Number(a) : null;\nline4\nline5\n");
    const diff = safe.diff({ files: ["sample.cjs"] });
    expect(diff).toContain("--- a/sample.cjs");
    expect(diff).toContain("+++ b/sample.cjs");
    expect(diff).toContain("-const x = Number(a) || null;");
    expect(diff).toContain("+const x = Number.isFinite(Number(a)) ? Number(a) : null;");
    expect(diff).toContain(" line1");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("buildReviewPayload serializes edit_file diffs instead of [object Object]", () => {
    const payload = agent.buildReviewPayload([{
      sub: { title: "Fix falsy zero" },
      report: "Updated ket-cli.cjs",
      toolResults: [{
        name: "edit_file",
        args: { path: "electron/ket-cli.cjs", old_text: "Number(v) || null", new_text: "Number.isFinite(Number(v)) ? Number(v) : null" },
        result: { ok: true, path: "electron/ket-cli.cjs" },
      }],
    }]);
    expect(payload).not.toContain("[object Object]");
    expect(payload).toContain("-Number(v) || null");
    expect(payload).toContain("+Number.isFinite(Number(v)) ? Number(v) : null");
  });
});