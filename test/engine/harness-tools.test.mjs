import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");
const { globToRegExp, makeGlobMatcher, lineDelta } = require("../../electron/engine/fs-tools.cjs");
const { runShell } = require("../../electron/engine/shell.cjs");
const { ENGINE_TOOL_DEFS } = require("../../electron/engine/tools.cjs");
const { evaluatePolicy } = require("../../electron/engine/policy.cjs");

let dir;
let gw;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-harness-"));
  fs.mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".ketcode", "cache"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.js"), "const alpha = 1;\n");
  fs.writeFileSync(path.join(dir, "src", "deep", "b.test.mjs"), "const alpha = 2;\n");
  fs.writeFileSync(path.join(dir, "readme.md"), "alpha docs\n");
  fs.writeFileSync(path.join(dir, "node_modules", "x", "i.js"), "alpha dep\n");
  fs.writeFileSync(path.join(dir, ".ketcode", "cache", "spill.txt"), "alpha spill\n");
  gw = createToolGateway({ projectDir: dir, mode: "auto" });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("glob", () => {
  it("matches ** and {a,b} patterns and skips vendor folders", async () => {
    const r = await gw.execute("glob", { pattern: "**/*.{js,mjs}" });
    expect(r.ok).toBe(true);
    expect(r.files.sort()).toEqual(["src/a.js", "src/deep/b.test.mjs"]);
  });
  it("a pattern without a slash matches file names anywhere", async () => {
    const r = await gw.execute("glob", { pattern: "*.test.mjs" });
    expect(r.files).toEqual(["src/deep/b.test.mjs"]);
  });
  it("is confined to the project and read-only in plan mode", async () => {
    const esc = await gw.execute("glob", { pattern: "*", path: "../.." });
    expect(esc.ok).toBe(false);
    expect(evaluatePolicy({ toolName: "glob", mode: "plan" }).decision).toBe("allow");
    expect(ENGINE_TOOL_DEFS.some((t) => t.name === "glob")).toBe(true);
  });
  it("globToRegExp basics", () => {
    expect(globToRegExp("src/**/*.js").test("src/a.js")).toBe(true);
    expect(globToRegExp("src/**/*.js").test("src/x/y/a.js")).toBe(true);
    expect(globToRegExp("src/*.js").test("src/x/a.js")).toBe(false);
    expect(makeGlobMatcher("*.md")("docs/readme.md")).toBe(true);
  });
});

describe("grep", () => {
  it("does not search spilled tool output or vendor folders", async () => {
    const r = await gw.execute("grep", { pattern: "alpha" });
    const files = r.hits.map((h) => h.file).sort();
    expect(files).toEqual(["readme.md", "src/a.js", "src/deep/b.test.mjs"]);
  });
  it("include limits the files searched", async () => {
    const r = await gw.execute("grep", { pattern: "alpha", include: "*.mjs" });
    expect(r.hits.map((h) => h.file)).toEqual(["src/deep/b.test.mjs"]);
  });
});

describe("edit results and stale-file guard", () => {
  it("edit_file and write_file report added/removed lines", async () => {
    const e = await gw.execute("edit_file", { path: "src/a.js", old_string: "const alpha = 1;", new_string: "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;" });
    expect(e.ok).toBe(true);
    expect(e.added).toBe(2);
    expect(e.removed).toBe(0);
    const w = await gw.execute("write_file", { path: "new.txt", content: "a\nb\nc\n" });
    expect(w.created).toBe(true);
    expect(w.added).toBeGreaterThanOrEqual(3);
  });
  it("lineDelta ignores unchanged head and tail", () => {
    expect(lineDelta("a\nb\nc", "a\nB\nc")).toEqual({ added: 1, removed: 1 });
    expect(lineDelta("", "x")).toEqual({ added: 1, removed: 1 });
  });
  it("refuses to edit a file that changed on disk after it was read", async () => {
    await gw.execute("read_file", { path: "src/a.js" });
    const p = path.join(dir, "src", "a.js");
    fs.writeFileSync(p, "const alpha = 99; // changed elsewhere\n");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(p, future, future);
    const r = await gw.execute("edit_file", { path: "src/a.js", old_string: "alpha = 99", new_string: "alpha = 5" });
    expect(r.ok).toBe(false);
    expect(r.stale).toBe(true);
    // after re-reading, the edit goes through
    await gw.execute("read_file", { path: "src/a.js" });
    const ok = await gw.execute("edit_file", { path: "src/a.js", old_string: "alpha = 99", new_string: "alpha = 5" });
    expect(ok.ok).toBe(true);
  });
  it("its own edits do not trip the guard", async () => {
    await gw.execute("read_file", { path: "src/a.js" });
    const a = await gw.execute("edit_file", { path: "src/a.js", old_string: "alpha = 1", new_string: "alpha = 2" });
    const b = await gw.execute("edit_file", { path: "src/a.js", old_string: "alpha = 2", new_string: "alpha = 3" });
    expect(a.ok && b.ok).toBe(true);
  });
  it("files never read are not guarded (new files, blind edits)", async () => {
    const r = await gw.execute("edit_file", { path: "readme.md", old_string: "alpha", new_string: "omega" });
    expect(r.ok).toBe(true);
  });
});

describe("run_command", () => {
  it("returns exit code and output", async () => {
    const r = await gw.execute("run_command", { command: 'node -e "console.log(41+1)"' });
    expect(r.ok).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("42");
    const f = await gw.execute("run_command", { command: 'node -e "process.exit(3)"' });
    expect(f.ok).toBe(false);
    expect(f.exitCode).toBe(3);
  });
  it("timeout kills the command and reports timedOut", async () => {
    const t0 = Date.now();
    const r = await runShell('node -e "setTimeout(()=>{},60000)"', { timeoutMs: 1000 });
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(15000);
  });
  it("Stop (AbortSignal) kills a running command promptly", async () => {
    const ac = new AbortController();
    const p = gw.execute("run_command", { command: 'node -e "setTimeout(()=>{},60000)"' }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 300);
    const t0 = Date.now();
    const r = await p;
    expect(r.aborted).toBe(true);
    expect(r.status).toBe("aborted");
    expect(r.timedOut).toBe(false);
    expect(Date.now() - t0).toBeLessThan(10000);
  });
  it("an already-aborted signal never starts the command", async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await runShell('node -e "require(\'fs\').writeFileSync(\'ran.txt\',\'x\')"', { cwd: dir, signal: ac.signal });
    expect(r.aborted).toBe(true);
    expect(fs.existsSync(path.join(dir, "ran.txt"))).toBe(false);
  });
  it.skipIf(process.platform === "win32")("kills grandchildren, not only the shell", async () => {
    const marker = path.join(dir, "grandchild.pid");
    const script = `require('child_process').spawn(process.execPath,['-e',"require('fs').writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},60000)",${JSON.stringify(marker)}],{stdio:'ignore'});setTimeout(()=>{},60000)`;
    const ac = new AbortController();
    const p = runShell(`node -e ${JSON.stringify(script)}`, { cwd: dir, signal: ac.signal });
    for (let i = 0; i < 50 && !fs.existsSync(marker); i += 1) await new Promise((r) => setTimeout(r, 100));
    expect(fs.existsSync(marker)).toBe(true);
    const gpid = Number(fs.readFileSync(marker, "utf8"));
    ac.abort();
    await p;
    await new Promise((r) => setTimeout(r, 300));
    // A killed process the container never reaped shows up as a zombie ("Z"): that is dead.
    let alive = true;
    try {
      process.kill(gpid, 0);
      try { alive = fs.readFileSync(`/proc/${gpid}/stat`, "utf8").split(") ")[1][0] !== "Z"; } catch { /* no /proc: kill(0) succeeded */ }
    } catch { alive = false; }
    expect(alive).toBe(false);
  });
});

describe("core loop: Stop reaches the running command", () => {
  it("aborting mid run_command ends the turn quickly with aborted:true", async () => {
    const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
    const ac = new AbortController();
    let calls = 0;
    const callModel = async () => {
      calls += 1;
      return { text: "", toolCalls: [{ id: "c1", name: "run_command", args: { command: 'node -e "setTimeout(()=>{},60000)"' } }] };
    };
    setTimeout(() => ac.abort(), 400);
    const t0 = Date.now();
    const res = await runCoreLoop({ userText: "run it", mode: "auto", projectDir: dir, gateway: gw, callModel, signal: ac.signal, maxSteps: 5 });
    expect(res.aborted).toBe(true);
    expect(calls).toBe(1);
    expect(Date.now() - t0).toBeLessThan(10000);
  });
  it("a long command with timeout_ms is not cut by the old 120s guard and reports timedOut", async () => {
    const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
    let calls = 0;
    const callModel = async () => {
      calls += 1;
      if (calls === 1) return { text: "", toolCalls: [{ id: "c1", name: "run_command", args: { command: 'node -e "setTimeout(()=>{},60000)"', timeout_ms: 1200 } }] };
      return { text: "It timed out.", toolCalls: [] };
    };
    const res = await runCoreLoop({ userText: "run it", mode: "auto", projectDir: dir, gateway: gw, callModel, maxSteps: 5 });
    const tr = res.toolResults.find((t) => t.name === "run_command");
    expect(tr.result.timedOut).toBe(true);
    expect(res.text).toContain("timed out");
  });
});
