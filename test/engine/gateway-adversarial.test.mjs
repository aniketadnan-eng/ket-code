import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createToolGateway, resolveConfinedPath } = require("../../electron/engine/tool-gateway.cjs");
const { clampTimeout, MAX_TIMEOUT_MS } = require("../../electron/engine/shell.cjs");

const BS = String.fromCharCode(92);

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ket-adv-"));
  const proj = path.join(root, "proj");
  const outside = path.join(root, "outside");
  fs.mkdirSync(proj);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "SECRET\n");
  fs.writeFileSync(path.join(proj, "héllo wörld ✓.txt"), "unicode\n");
  fs.writeFileSync(path.join(proj, "a.txt"), "one\ntwo\n");
  return { root, proj, outside };
}

describe("adversarial paths and bad tool calls", () => {
  it("blocks escapes: .., absolute, drive-letter, UNC, and junction", () => {
    const { root, proj, outside } = setup();
    try {
      expect(resolveConfinedPath(proj, "../outside/secret.txt", false).ok).toBe(false);
      expect(resolveConfinedPath(proj, path.join(outside, "secret.txt"), false).ok).toBe(false);
      expect(resolveConfinedPath(proj, `C:${BS}Windows${BS}win.ini`, false).ok).toBe(false);
      expect(resolveConfinedPath(proj, "C:/Windows/win.ini", false).ok).toBe(false);
      expect(resolveConfinedPath(proj, `${BS}${BS}server${BS}share${BS}x`, false).ok).toBe(false);
      expect(resolveConfinedPath(proj, "a.txt\0.js", false).ok).toBe(false);
      const j = path.join(proj, "junc");
      try {
        fs.symlinkSync(outside, j, "junction");
        expect(resolveConfinedPath(proj, "junc/secret.txt", false).ok).toBe(false);
      } catch {
        // Creating a junction may be blocked; the lexical checks above still ran.
      }
      // Normal relative path with backslashes stays inside.
      const ok = resolveConfinedPath(proj, `sub${BS}file.txt`, false);
      expect(ok.ok).toBe(true);
      expect(ok.resolved.startsWith(proj)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles unicode/space names and returns clear errors for bad args", async () => {
    const { root, proj } = setup();
    try {
      const gw = createToolGateway({ projectDir: proj, mode: "auto", fullAccess: false });
      const uni = await gw.execute("read_file", { path: "héllo wörld ✓.txt" });
      expect(uni.ok).toBe(true);
      expect(uni.content).toBe("unicode\n");

      expect((await gw.execute("read_file", {})).error).toMatch(/Missing required/i);
      expect((await gw.execute("read_file", { path: 123 })).error).toMatch(/must be string/i);
      expect((await gw.execute("read_file", { path: "a.txt", bogus: true })).ok).toBe(true);
      expect((await gw.execute("not_a_tool", {})).error).toMatch(/Unknown tool/i);
      expect((await gw.execute("read_file", { path: "../outside/secret.txt" })).error).toMatch(/escapes projectDir/i);
      expect((await gw.execute("run_command", { command: "echo hi", cwd: ".." })).error).toMatch(/escapes projectDir/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps stale-file guard working after edits and allows write over existing file", async () => {
    const { root, proj } = setup();
    try {
      const gw = createToolGateway({ projectDir: proj, mode: "auto", fullAccess: true });
      expect((await gw.execute("read_file", { path: "a.txt" })).ok).toBe(true);
      expect((await gw.execute("edit_file", { path: "a.txt", old_string: "one", new_string: "ONE" })).ok).toBe(true);
      // Edit twice in a row against the new content works.
      expect((await gw.execute("edit_file", { path: "a.txt", old_string: "two", new_string: "TWO" })).ok).toBe(true);
      // External change after the last read/edit is refused.
      await new Promise((r) => setTimeout(r, 20));
      fs.writeFileSync(path.join(proj, "a.txt"), "changed outside\n");
      const stale = await gw.execute("edit_file", { path: "a.txt", old_string: "changed", new_string: "x" });
      expect(stale.ok).toBe(false);
      expect(stale.stale).toBe(true);
      // write_file is guarded too until the model re-reads the changed file.
      const staleWrite = await gw.execute("write_file", { path: "a.txt", content: "fresh\n" });
      expect(staleWrite.ok).toBe(false);
      expect(staleWrite.stale).toBe(true);
      expect((await gw.execute("read_file", { path: "a.txt" })).ok).toBe(true);
      const w = await gw.execute("write_file", { path: "a.txt", content: "fresh\n" });
      expect(w.ok).toBe(true);
      expect(w.created).toBe(false);
      // A file that was never read can be written over directly.
      fs.writeFileSync(path.join(proj, "existing.txt"), "old\n");
      const over = await gw.execute("write_file", { path: "existing.txt", content: "new\n" });
      expect(over.ok).toBe(true);
      expect(over.created).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("command timeout and output bounds", () => {
  it("clamps timeout_ms between 1 s and 600 s", () => {
    expect(clampTimeout(1)).toBe(1000);
    expect(clampTimeout(0)).toBeGreaterThanOrEqual(1000);
    expect(clampTimeout(999999)).toBe(MAX_TIMEOUT_MS);
    expect(MAX_TIMEOUT_MS).toBe(600000);
  });

  it("times out a silent command and caps huge output", async () => {
    const { root, proj } = setup();
    try {
      const gw = createToolGateway({ projectDir: proj, mode: "auto", fullAccess: true });
      const t = await gw.execute("run_command", { command: "node -e \"setTimeout(()=>{},5000)\"", timeout_ms: 1 });
      expect(t.timedOut).toBe(true);
      expect(t.ok).toBe(false);

      const silent = await gw.execute("run_command", { command: "node -e \"process.exit(0)\"" });
      expect(silent.ok).toBe(true);
      expect(silent.stdout).toBe("");

      const big = await gw.execute("run_command", { command: "node -e \"process.stdout.write('x'.repeat(4500000))\"" });
      expect(big.ok).toBe(true);
      expect(big.outputTruncated).toBe(true);
      expect(String(big.stdout).length).toBeLessThanOrEqual(4_000_000 + 64);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
