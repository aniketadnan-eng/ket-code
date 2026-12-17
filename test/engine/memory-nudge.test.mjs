// Ket memory part 5: the uncommitted memory nudge, moved to Engine v2.
// After 10 user turns with no memory_write, a hidden system note asks the model
// to save durable facts. Never emitted as a UI event. Plan mode has no write tools.
import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const memory = require("../../electron/engine/memory.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-nudge-v2-"));

describe("memoryNudge pure logic (engine v2)", () => {
  it("fires at 10 turns without a memory_write, silent below", () => {
    expect(memory.memoryNudge({ turnsSinceWrite: 9 })).toBe(null);
    expect(memory.memoryNudge({ turnsSinceWrite: 10 })).toMatch(/memory_write/);
    expect(memory.memoryNudge({ turnsSinceWrite: 20 })).toMatch(/memory_write/);
  });
  it("never nudges in plan mode (no write tools available)", () => {
    expect(memory.memoryNudge({ turnsSinceWrite: 10, mode: "plan" })).toBe(null);
  });
  it("note forbids secrets and file contents", () => {
    const note = memory.memoryNudge({ turnsSinceWrite: 10 });
    expect(note).toMatch(/password|key/i);
    expect(note).toMatch(/file contents/i);
  });
});

async function drive(ctx, extra = {}) {
  const ws = tmp();
  const events = [];
  const calls = [];
  const settings = { projects: { current: ws } };
  const res = await runTurn({
    userText: "please fix the bug in app.js",
    mode: "auto",
    sessionId: extra.sessionId || "nudge-session",
    settings,
    homeDir: ws,
    dataDir: ctx.dataDir,
    ctx,
    onEvent: (e) => events.push(e),
    callModel: vi.fn(async (params) => {
      calls.push(params);
      if (typeof extra.onCall === "function") return extra.onCall(params, calls.length);
      return { text: "done", toolCalls: [] };
    }),
  });
  fs.rmSync(ws, { recursive: true, force: true });
  return { res, calls, events };
}

describe("runTurn memory nudge integration (engine v2)", () => {
  it("injects the nudge as a hidden system message on turn 10, resets counter after", async () => {
    const dataDir = tmp();
    try {
      const ctx = { dataDir, _memTurns: 9 };
      const { calls, events } = await drive(ctx);
      const systemTexts = calls[0].messages
        .filter((m) => m.role === "system")
        .map((m) => String(m.text ?? m.content ?? ""));
      expect(systemTexts.some((t) => /MEMORY NUDGE/.test(t))).toBe(true);
      expect(ctx._memTurns).toBe(0);
      // Hidden from the UI: no emitted token/stage contains the nudge text.
      expect(JSON.stringify(events)).not.toContain("MEMORY NUDGE");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does not nudge below the interval", async () => {
    const dataDir = tmp();
    try {
      const ctx = { dataDir, _memTurns: 3 };
      const { calls } = await drive(ctx);
      const systemTexts = calls[0].messages
        .filter((m) => m.role === "system")
        .map((m) => String(m.text ?? m.content ?? ""));
      expect(systemTexts.some((t) => /MEMORY NUDGE/.test(t))).toBe(false);
      expect(ctx._memTurns).toBe(4);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("never nudges in plan mode", async () => {
    const dataDir = tmp();
    const ws = tmp();
    try {
      const ctx = { dataDir, _memTurns: 9 };
      const calls = [];
      await runTurn({
        userText: "please inspect app.js and plan the fix",
        mode: "plan",
        sessionId: "nudge-plan",
        settings: { projects: { current: ws } },
        homeDir: ws,
        dataDir,
        ctx,
        callModel: vi.fn(async (params) => {
          calls.push(params);
          return { text: "Plan: read app.js", toolCalls: [] };
        }),
      });
      const systemTexts = calls[0].messages
        .filter((m) => m.role === "system")
        .map((m) => String(m.text ?? m.content ?? ""));
      expect(systemTexts.some((t) => /MEMORY NUDGE/.test(t))).toBe(false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("a memory_write tool result zeroes the counter", async () => {
    const dataDir = tmp();
    try {
      const writes = [];
      const ctx = {
        dataDir,
        _memTurns: 5,
        memory: { write: (k, v) => { writes.push([k, v]); return { ok: true, key: k }; }, read: () => "" },
      };
      const { calls } = await drive(ctx, {
        sessionId: "nudge-write",
        onCall: (params, n) => {
          if (n === 1) {
            return {
              text: "",
              toolCalls: [{ id: "m1", name: "memory_write", args: { key: "answer style", value: "prefers short answers" } }],
            };
          }
          return { text: "Saved.", toolCalls: [] };
        },
      });
      expect(writes).toEqual([["answer style", "prefers short answers"]]);
      expect(ctx._memTurns).toBe(0);
      expect(calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
