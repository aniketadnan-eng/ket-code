import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

function makeWorkspace() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-grep-"));
  fs.mkdirSync(path.join(tmp, "src", "nested"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(tmp, ".git"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "dist"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "build"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "src", "nested", "deep.cjs"), "const needleSymbol = 1;\n", "utf8");
  fs.writeFileSync(path.join(tmp, "src", "crlf.cjs"), "line one\r\nneedleSymbol = 2\r\nline three\r\n", "utf8");
  fs.writeFileSync(path.join(tmp, "src", "meta.cjs"), "call foo123 and foo([ here\n", "utf8");
  fs.writeFileSync(path.join(tmp, "dist", "out.js"), "const needleSymbol = 3;\n", "utf8");
  fs.writeFileSync(path.join(tmp, "build", "out.js"), "const needleSymbol = 4;\n", "utf8");
  fs.writeFileSync(path.join(tmp, "node_modules", "pkg", "index.js"), "needleSymbol\n", "utf8");
  fs.writeFileSync(path.join(tmp, ".git", "config"), "needleSymbol\n", "utf8");
  return tmp;
}

describe("Fix 3: grep reliability", () => {
  it("recurses into nested directories and skips .git, node_modules, dist, and build", async () => {
    const tmp = makeWorkspace();
    try {
      const gw = createToolGateway({ projectDir: tmp, mode: "ask" });
      const res = await gw.execute("grep", { pattern: "needleSymbol" });
      expect(res.ok).toBe(true);
      const files = res.hits.map((h) => h.file);
      expect(files).toContain("src/nested/deep.cjs");
      expect(files).toContain("src/crlf.cjs");
      expect(files).not.toContain("dist/out.js");
      expect(files).not.toContain("build/out.js");
      expect(files.some((f) => f.includes("node_modules"))).toBe(false);
      expect(files.some((f) => f.includes(".git/"))).toBe(false);
      expect(res.summary).toMatch(/\d+ matches in \d+ files searched/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles CRLF files without a trailing carriage return in hit text", async () => {
    const tmp = makeWorkspace();
    try {
      const gw = createToolGateway({ projectDir: tmp, mode: "ask" });
      const res = await gw.execute("grep", { pattern: "needleSymbol = 2", path: "src/crlf.cjs" });
      expect(res.ok).toBe(true);
      expect(res.hits.length).toBe(1);
      expect(res.hits[0].line).toBe(2);
      expect(res.hits[0].text.endsWith("\r")).toBe(false);
      expect(res.summary).toBe("1 matches in 1 files searched");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("accepts backslash paths and the pattern/query and path/dir aliases", async () => {
    const tmp = makeWorkspace();
    try {
      const gw = createToolGateway({ projectDir: tmp, mode: "ask" });
      const backslash = await gw.execute("grep", { pattern: "needleSymbol", path: "src\\nested" });
      expect(backslash.ok).toBe(true);
      expect(backslash.hits.some((h) => h.file === "src/nested/deep.cjs")).toBe(true);

      const queryAlias = await gw.execute("grep", { query: "needleSymbol", dir: "src/nested" });
      expect(queryAlias.ok).toBe(true);
      expect(queryAlias.hits.some((h) => h.file === "src/nested/deep.cjs")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports valid regex and falls back to literal for invalid regex or metacharacters", async () => {
    const tmp = makeWorkspace();
    try {
      const gw = createToolGateway({ projectDir: tmp, mode: "ask" });
      const regex = await gw.execute("grep", { pattern: "foo\\d+", path: "src/meta.cjs" });
      expect(regex.ok).toBe(true);
      expect(regex.hits.length).toBeGreaterThan(0);

      const invalid = await gw.execute("grep", { pattern: "foo([", path: "src/meta.cjs" });
      expect(invalid.ok).toBe(true);
      expect(invalid.hits.length).toBe(1);
      expect(invalid.hits[0].text).toContain("foo([");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports a clear error for a missing search path instead of empty hits", async () => {
    const tmp = makeWorkspace();
    try {
      const gw = createToolGateway({ projectDir: tmp, mode: "ask" });
      const res = await gw.execute("grep", { pattern: "needleSymbol", path: "does/not/exist" });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("not found");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
