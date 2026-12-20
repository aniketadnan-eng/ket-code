import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import hl from "../electron/engine/hashline.cjs";

const HL = hl; // module.exports object

describe("hashline: anchor hashing", () => {
  it("is deterministic and 8 hex chars", () => {
    const a = HL.anchorHash("const x = 1;");
    const b = HL.anchorHash("const x = 1;");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}$/);
  });
  it("trims trailing whitespace before hashing", () => {
    expect(HL.anchorHash("foo   ")).toBe(HL.anchorHash("foo"));
  });
  it("differs on different content", () => {
    expect(HL.anchorHash("foo")).not.toBe(HL.anchorHash("bar"));
  });
});

describe("hashline: anchor parsing", () => {
  it("parses a valid {N:H8} token", () => {
    expect(HL.parseAnchor("12:ab12cd34")).toEqual({ line: 12, hash: "ab12cd34" });
  });
  it("rejects junk and short hashes", () => {
    expect(HL.parseAnchor("nope")).toBeNull();
    expect(HL.parseAnchor("1:abcd")).toBeNull();
    expect(HL.parseAnchor("0:ab12cd34")).toBeNull();
  });
});

describe("hashline: applyHashEdits (pure)", () => {
  const lines = ["function f() {", "  return 1;", "}"];

  it("replaces an anchored line", () => {
    const h = HL.anchorHash(lines[1]);
    const r = HL.applyHashEdits(lines, [{ anchor: `2:${h}`, old: "  return 1;", new: "  return 2;" }], { windowStart: 1 });
    expect(r.ok).toBe(true);
    expect(r.applied).toBe(1);
    expect(r.lines[1]).toBe("  return 2;");
  });

  it("rejects a stale batch atomically (no partial write)", () => {
    const good = HL.anchorHash(lines[0]);
    const r = HL.applyHashEdits(lines, [
      { anchor: `2:deadbeef`, old: "  return 1;", new: "  return 9;" },
      { anchor: `1:${good}`, old: "function f() {", new: "function f(x) {" },
    ], { windowStart: 1 });
    expect(r.ok).toBe(false);
    expect(r.rejected).toBe(true);
    expect(r.lines).toBe(lines); // unchanged reference
    expect(r.stale[0].reason).toBe("stale-hash");
  });

  it("applies multiple edits bottom-up without index drift", () => {
    const bl = ["a", "b", "c", "d", "e"];
    const edits = [
      { anchor: `5:${HL.anchorHash("e")}`, old: "e", new: "E1\nE2" },
      { anchor: `2:${HL.anchorHash("b")}`, old: "b", new: "B" },
    ];
    const r = HL.applyHashEdits(bl, edits, { windowStart: 1 });
    expect(r.applied).toBe(2);
    expect(r.lines.join(",")).toBe("a,B,c,d,E1,E2");
  });

  it("locates the anchor when context lines sit above it in old", () => {
    const bl = ["x", "target", "y"];
    const h = HL.anchorHash("target");
    const r = HL.applyHashEdits(bl, [{ anchor: `2:${h}`, old: "x\ntarget", new: "x\nTARGET" }], { windowStart: 1 });
    expect(r.ok).toBe(true);
    expect(r.lines[1]).toBe("TARGET");
  });
});

describe("hashline: withLineAnchors", () => {
  it("prepends parseable anchors", () => {
    const wa = HL.withLineAnchors("line one\nline two", 1);
    expect(wa.text.startsWith("{1:")).toBe(true);
    expect(wa.text).toContain("{2:");
    const tok = wa.text.split("\n")[0].match(/^\{(\d+:[0-9a-f]{8})\}/)[1];
    expect(HL.parseAnchor(tok).hash).toBe(HL.anchorHash("line one"));
  });
});

describe("hashline: executeHashEdits (filesystem)", () => {
  it("edits a temp file and writes the result", () => {
    const tf = path.join(os.tmpdir(), `hk-${Date.now()}.txt`);
    fs.writeFileSync(tf, "alpha\nbeta\ngamma\n", "utf8");
    const fileLines = ["alpha", "beta", "gamma"];
    const res = HL.executeHashEdits(tf, {
      edits: [{ anchor: `2:${HL.anchorHash("beta")}`, old: "beta", new: "BETA" }],
      windowStart: 1,
    });
    expect(res.ok).toBe(true);
    expect(res.applied).toBe(1);
    expect(fs.readFileSync(tf, "utf8")).toBe("alpha\nBETA\ngamma\n");
    fs.unlinkSync(tf);
  });

  it("rejects a stale edit without touching the file", () => {
    const tf = path.join(os.tmpdir(), `hk-${Date.now()}.txt`);
    fs.writeFileSync(tf, "alpha\nbeta\ngamma\n", "utf8");
    const before = fs.readFileSync(tf, "utf8");
    const res = HL.executeHashEdits(tf, {
      edits: [{ anchor: `2:deadbeef`, old: "beta", new: "BETA" }],
      windowStart: 1,
    });
    expect(res.ok).toBe(false);
    expect(res.rejected).toBe(true);
    expect(fs.readFileSync(tf, "utf8")).toBe(before);
    fs.unlinkSync(tf);
  });
});
