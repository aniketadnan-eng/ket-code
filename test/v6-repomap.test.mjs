// KetCode V6.0 — PATCH 1 tests: the instant deterministic repo map generator.
// Verifies: byte-stable output across runs (KV-cache friendly), accurate export/function
// extraction with line numbers, alphabetical sorting, ignored dirs, the write-triggered
// cache invalidation, and the static-prompt injection. Nothing here weakens an existing test.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const req = (f) => require(path.join(__dirname, "..", "electron", f));
const { buildRepoMap, getRepoMap, invalidateRepoMap } = req("repomap.cjs");
const { systemPrompt } = req("agent.cjs");

// A tiny fixture tree with KNOWN line numbers so extraction can be asserted exactly.
// providers.cjs:  1 // header | 4 function isLocalEndpoint | 6 const requestBody arrow | 8 class Pool | 10 module.exports
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-repomap-"));
  fs.mkdirSync(path.join(dir, "electron"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(dir, "electron", "providers.cjs"),
    "// header\r\n" +
    "const fs = require(\"node:fs\");\r\n" +
    "\r\n" +
    "function isLocalEndpoint(url) { return true; }\r\n" +
    "\r\n" +
    "const requestBody = (cfg) => cfg;\r\n" +
    "\r\n" +
    "class Pool {}\r\n" +
    "\r\n" +
    "module.exports = { isLocalEndpoint, requestBody, Pool, complete };\r\n");
  fs.writeFileSync(path.join(dir, "electron", "agent.cjs"),
    "function runTurn(opts) { return opts; }\r\nmodule.exports = { runTurn };\r\n");
  fs.writeFileSync(path.join(dir, "index.js"), "module.exports = {};\r\n");
  fs.writeFileSync(path.join(dir, "node_modules", "pkg", "secret.js"), "module.exports = { shouldNeverAppear: true };\r\n");
  fs.writeFileSync(path.join(dir, "notes.md"), "# not code\r\n");
  return dir;
}

describe("PATCH 1 — deterministic repo map", () => {
  it("output is byte-stable across two runs (KV-cache friendly, no timestamps)", () => {
    const dir = fixture();
    const a = buildRepoMap(dir);
    const b = buildRepoMap(dir);
    expect(a).toBe(b);
    expect(a.length).toBeGreaterThan(0);
    expect(a).not.toMatch(/\d{4}-\d{2}-\d{2}/); // no date stamps inside the map
  });

  it("extracts exports, functions, classes and arrow consts with exact line numbers", () => {
    const dir = fixture();
    const map = buildRepoMap(dir);
    expect(map).toMatch(/electron\/providers\.cjs \(10L\)/);
    expect(map).toMatch(/isLocalEndpoint:4/);    // function declaration, line 4
    expect(map).toMatch(/requestBody:6/);        // arrow const, line 6
    expect(map).toMatch(/Pool:8/);               // class, line 8
    expect(map).toMatch(/exports=\[isLocalEndpoint, requestBody, Pool, complete\]/);
    expect(map).toMatch(/runTurn:1/);
  });

  it("sorts file paths alphabetically; ignores node_modules and non-code files", () => {
    const dir = fixture();
    const map = buildRepoMap(dir);
    expect(map).not.toMatch(/node_modules/);
    expect(map).not.toMatch(/shouldNeverAppear/);
    expect(map).not.toMatch(/notes\.md/);
    const iAgent = map.indexOf("electron/agent.cjs");
    const iProviders = map.indexOf("electron/providers.cjs");
    const iIndex = map.indexOf("index.js");
    expect(iAgent).toBeGreaterThanOrEqual(0);
    expect(iProviders).toBeGreaterThan(iAgent); // agent < providers alphabetically
    expect(iIndex).toBeGreaterThan(iProviders); // electron/... < index.js
  });

  it("getRepoMap caches; invalidateRepoMap (the tools.cjs write trigger) forces a rebuild", () => {
    const dir = fixture();
    invalidateRepoMap();
    const first = getRepoMap(dir);
    expect(first).toMatch(/electron\/providers\.cjs/);
    // A new file appears — the CACHED map must not rescan (byte-stable prompt prefix).
    fs.writeFileSync(path.join(dir, "electron", "brand-new.cjs"), "module.exports = { fresh: 1 };\r\n");
    expect(getRepoMap(dir)).toBe(first);
    // Exactly what tools.cjs write_file does after a write:
    invalidateRepoMap();
    const second = getRepoMap(dir);
    expect(second).not.toBe(first);
    expect(second).toMatch(/brand-new\.cjs/);
  });

  it("write_file through tools.cjs invalidates the cache end-to-end", async () => {
    // assertSafe blocks writes under WINDIR and %LOCALAPPDATA%\Temp (== os.tmpdir() on Windows),
    // so this fixture lives under the home dir and is removed afterwards — portable, never blocked.
    const dir = fs.mkdtempSync(path.join(os.homedir(), "ket-repomap-e2e-"));
    try {
      fs.mkdirSync(path.join(dir, "electron"), { recursive: true });
      fs.writeFileSync(path.join(dir, "electron", "providers.cjs"),
        "function isLocalEndpoint(url) { return true; }\r\nmodule.exports = { isLocalEndpoint };\r\n");
      invalidateRepoMap();
      const before = getRepoMap(dir);
      expect(before).toMatch(/providers\.cjs/);
      const tools = req("tools.cjs");
      const result = await tools.findTool("write_file").run(
        { path: path.join(dir, "electron", "via-tool.cjs"), content: "module.exports = { viaTool: 1 };\r\n" },
        { projectDir: dir, fullAccess: true },
      );
      expect(result.ok).toBe(true);
      const after = getRepoMap(dir);
      expect(after).not.toBe(before);
      expect(after).toMatch(/via-tool\.cjs/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the repo map rides in the static system prompt and stays byte-stable across clocks", () => {
    const dir = fixture();
    invalidateRepoMap();
    const a = systemPrompt({ mode: "auto", tools: [], projectDir: dir, now: new Date(0), fullAccess: false });
    const b = systemPrompt({ mode: "auto", tools: [], projectDir: dir, now: new Date(), fullAccess: false });
    expect(a).toBe(b);
    expect(a).toMatch(/REPO MAP/);
    expect(a).toMatch(/electron\/providers\.cjs/);
    expect(a).toMatch(/isLocalEndpoint:4/);
  });

  it("a missing or null rootDir yields an empty map without throwing", () => {
    expect(buildRepoMap("Z:\\definitely-not-here-12345")).toBe("");
    expect(buildRepoMap(null)).toBe("");
    expect(getRepoMap(null)).toBe("");
    expect(getRepoMap(undefined)).toBe("");
  });

  it("the map is capped near 2,000 tokens (~8,000 chars) on big trees, with a deterministic marker", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-repomap-big-"));
    for (let i = 0; i < 120; i += 1) {
      const name = `file_with_a_long_name_${String(i).padStart(3, "0")}.cjs`;
      fs.writeFileSync(path.join(dir, name),
        `function function_with_a_long_name_${i}() {}\r\nmodule.exports = { function_with_a_long_name_${i} };\r\n`);
    }
    const map = buildRepoMap(dir);
    expect(map.length).toBeLessThanOrEqual(8500); // 8,000 budget + overflow marker
    expect(map).toMatch(/omitted/);               // deterministic overflow marker
    expect(buildRepoMap(dir)).toBe(map);          // still byte-stable when capped
  });
});