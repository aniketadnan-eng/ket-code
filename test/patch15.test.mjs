// KetCode V5.14.21 PATCH 15 - fence ALL code boxes using [data-code-block="true"] wrappers.
// BEHAVIOR tests: call fenceCodeBlocks(full, blocks) directly (loaded from the module).
// These cannot prove the real ChatGPT page, only the code path.
import { describe, expect, it } from "vitest";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const req = (m) => require(path.join(appRoot, "electron", m));
const { fenceCodeBlocks } = req("webconsult.cjs");

const FENCE = String.fromCharCode(96).repeat(3);
const NL = "\n";

describe("PATCH 15: fenceCodeBlocks behavior", () => {
  it("T1 python box: fenced with python tag, labels gone, indent kept", () => {
    const full = "Intro\nPython\nRun\ndef f():\n    return 1\nOutro";
    const blocks = [{ whole: "Python\nRun\ndef f():\n    return 1", header: "Python\nRun", body: "def f():\n    return 1" }];
    expect(fenceCodeBlocks(full, blocks)).toBe("Intro\n" + FENCE + "python\ndef f():\n    return 1\n" + FENCE + "\nOutro");
  });

  it("T2 plain text box: no language tag, label gone", () => {
    const full = "Plain text\nolleh";
    const blocks = [{ whole: "Plain text\nolleh", header: "Plain text", body: "olleh" }];
    expect(fenceCodeBlocks(full, blocks)).toBe(FENCE + "\nolleh\n" + FENCE);
  });

  it("T3 two identical boxes: both replaced in order, mid kept", () => {
    const full = "Plain text\nolleh\nmid\nPlain text\nolleh";
    const blocks = [
      { whole: "Plain text\nolleh", header: "Plain text", body: "olleh" },
      { whole: "Plain text\nolleh", header: "Plain text", body: "olleh" },
    ];
    expect(fenceCodeBlocks(full, blocks)).toBe(FENCE + "\nolleh\n" + FENCE + "\nmid\n" + FENCE + "\nolleh\n" + FENCE);
  });

  it("T4 whole not found but body found: body fenced, label line kept", () => {
    const full = "A\nPython\nx = 1\nB";
    const blocks = [{ whole: "NOPE", header: "Python", body: "x = 1" }];
    expect(fenceCodeBlocks(full, blocks)).toBe("A\nPython\n" + FENCE + "python\nx = 1\n" + FENCE + "\nB");
  });

  it("T5 nothing found: output equals input", () => {
    const full = "nothing matches here";
    const blocks = [{ whole: "NOPE", header: "Python", body: "alsomissing" }];
    expect(fenceCodeBlocks(full, blocks)).toBe(full);
  });

  it("T6 blank-line halving inside the fence", () => {
    const b1 = [{ whole: "", header: "", body: "a\n\n\n\n\nb" }];
    expect(fenceCodeBlocks("a\n\n\n\n\nb", b1)).toBe(FENCE + "\na\n\n\nb\n" + FENCE);
    const b2 = [{ whole: "", header: "", body: "a\n\n\nb" }];
    expect(fenceCodeBlocks("a\n\n\nb", b2)).toBe(FENCE + "\na\n\nb\n" + FENCE);
  });

  it("T7 empty body skipped; empty or missing blocks return full", () => {
    expect(fenceCodeBlocks("keep me", [{ whole: "", header: "", body: "   " }])).toBe("keep me");
    expect(fenceCodeBlocks("keep me", [])).toBe("keep me");
    expect(fenceCodeBlocks("keep me", undefined)).toBe("keep me");
  });

  it("T8 source guard: no backtick, no ${, no backslash in the function source", () => {
    const src = fenceCodeBlocks.toString();
    for (const ch of src) {
      const c = ch.charCodeAt(0);
      if (c === 96) throw new Error("backtick found");
      if (c === 92) throw new Error("backslash found");
    }
    expect(src.includes(String.fromCharCode(36) + String.fromCharCode(123))).toBe(false);
  });
});
