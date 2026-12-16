import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { parseToolArgs, repairJson } = require("../../electron/engine/parse.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ket-${name}-`));
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

describe("Item 2: malformed tool calls repair and recoverable errors", () => {
  it("repairs trailing commas and single quotes", () => {
    const r = parseToolArgs("{path: 'a.txt',}", {});
    expect(r.ok).toBe(true);
    expect(r.args.path).toBe("a.txt");
  });

  it("repairs JSON embedded in prose", () => {
    const r = repairJson("Sure, here you go: {\"n\": 5,} done");
    expect(r).toEqual({ n: 5 });
  });

  it("returns a recoverable error for unknown tools", async () => {
    const dir = tmpDir("mal");
    try {
      const gw = createToolGateway({ projectDir: dir, mode: "auto" });
      const res = await gw.execute("totally_unknown_tool", {});
      expect(res.ok).toBe(false);
      expect(String(res.error)).toMatch(/unknown tool/i);
    } finally {
      rm(dir);
    }
  });

  it("returns a recoverable error for invalid JSON that cannot be repaired", () => {
    const r = parseToolArgs("{not json at all", {});
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/invalid json/i);
  });

  it("coerces double-encoded args", () => {
    const r = parseToolArgs({ items: '["a","b"]' }, { properties: { items: { type: "array" } } });
    expect(r.ok).toBe(true);
    expect(r.args.items).toEqual(["a", "b"]);
  });
});
