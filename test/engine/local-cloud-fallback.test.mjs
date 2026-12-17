import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runTurn } = require("../../electron/engine/index.cjs");
const { createEventLog } = require("../../electron/engine/event-log.cjs");

function readLines(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

describe("Local-to-cloud fallback (empty local reply)", () => {
  it("empty local reply -> falls back to cloud; result + UI + events.log show fallback", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-fb-empty-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-fb-empty-log-"));
    const logFile = path.join(dataDir, "events.log");
    const log = createEventLog({ path: logFile, sessionId: "s-fb", turnId: "t-fb" });
    const events = [];
    let calls = 0;
    const callModel = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { text: "", toolCalls: [] };
      return { text: "Cloud answer.", toolCalls: [] };
    });
    const callLocal = vi.fn(async () => ({ text: "", toolCalls: [] }));

    try {
      const res = await runTurn({
        userText: "Fix the bug in src/app.js",
        mode: "code",
        hasTools: true,
        callModel,
        callLocal,
        onEvent: (e) => events.push(e),
        eventLog: log,
        sessionId: "s-fb",
        turnId: "t-fb",
        ctx: { dataDir },
      });
      await log.flush();

      expect(callModel).toHaveBeenCalled();
      expect(res.ok).toBe(true);
      expect(res.text).toBe("Cloud answer.");
      expect(res.tier).toBe("cloud");
      expect(res.fallbackFrom).toBe("local");

      // UI label shows fallback happened
      expect(events.some((e) => e.tier === "cloud" && e.fallbackFrom === "local")).toBe(true);

      // events.log shows fallback happened
      const lines = readLines(logFile);
      expect(lines.some((l) => l.fallbackFrom === "local")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("tool-call-only local reply -> does NOT fall back", async () => {
    const events = [];
    let calls = 0;
    const callModel = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { text: "", toolCalls: [{ id: "c1", name: "read_file", args: { path: "nope.js" } }] };
      return { text: "done locally", toolCalls: [] };
    });
    const callLocal = vi.fn(async () => ({ text: "", toolCalls: [] }));

    const res = await runTurn({
      userText: "Fix the bug in src/app.js",
      mode: "code",
      hasTools: true,
      callModel,
      callLocal,
      onEvent: (e) => events.push(e),
    });

    expect(res.fallbackFrom).toBeUndefined();
    expect(res.tier).toBe("local");
    expect(events.some((e) => e.fallbackFrom === "local")).toBe(false);
  });

  it("cloud failure during fallback -> propagates the error", async () => {
    const callModel = vi.fn(async () => {
      throw new Error("Cloud down");
    });
    const callLocal = vi.fn(async () => ({ text: "", toolCalls: [] }));

    await expect(
      runTurn({
        userText: "Fix the bug in src/app.js",
        mode: "code",
        hasTools: true,
        callModel,
        callLocal,
      })
    ).rejects.toThrow(/Cloud down/);
  });

  it("tool task with empty final text -> falls back to cloud", async () => {
    const events = [];
    let calls = 0;
    const callModel = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { text: "", toolCalls: [{ id: "c1", name: "read_file", args: { path: "nope.js" } }] };
      if (calls === 2) return { text: "", toolCalls: [] };
      return { text: "Cloud answer.", toolCalls: [] };
    });
    const callLocal = vi.fn(async () => ({ text: "", toolCalls: [] }));

    const res = await runTurn({
      userText: "Fix the bug in src/app.js",
      mode: "code",
      hasTools: true,
      callModel,
      callLocal,
      onEvent: (e) => events.push(e),
    });

    expect(callModel).toHaveBeenCalled();
    expect(res.fallbackFrom).toBe("local");
    expect(res.tier).toBe("cloud");
    expect(res.text).toBe("Cloud answer.");
  });

  it("Stop (aborted) -> no fallback, aborted result", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const callModel = vi.fn(async () => ({ text: "no", toolCalls: [] }));
    const callLocal = vi.fn(async () => ({ text: "", toolCalls: [] }));

    const res = await runTurn({
      userText: "Fix the bug in src/app.js",
      mode: "code",
      hasTools: true,
      callModel,
      callLocal,
      signal: ctl.signal,
    });

    expect(res.aborted).toBe(true);
    expect(callModel).not.toHaveBeenCalled();
    expect(callLocal).not.toHaveBeenCalled();
    expect(res.fallbackFrom).toBeUndefined();
  });

  it("fallback: a write tool runs exactly once (local runs it, cloud does not repeat)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-fb-write-"));
    const file = path.join(dir, "out.txt");
    let writes = 0;
    const onBeforeEdit = () => { writes += 1; };
    let calls = 0;
    const callModel = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          text: "",
          toolCalls: [{ id: "w1", name: "write_file", args: { path: file, content: "hello" } }],
        };
      }
      if (calls === 2) return { text: "", toolCalls: [] };
      if (calls === 3) return { text: "", toolCalls: [] };
      return { text: "Cloud finished.", toolCalls: [] };
    });
    const callLocal = vi.fn(async () => ({ text: "", toolCalls: [] }));

    const res = await runTurn({
      userText: "Write hello to out.txt",
      mode: "auto",
      hasTools: true,
      fullAccess: true,
      ctx: { projectDir: dir },
      callModel,
      callLocal,
      onBeforeEdit,
    });

    expect(res.fallbackFrom).toBe("local");
    expect(res.tier).toBe("cloud");
    expect(writes).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
