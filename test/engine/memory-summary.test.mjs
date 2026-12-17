// Ket memory part 1: per-chat running summary.
// On reopen the model gets the summary plus recent messages (not the whole chat).
// The summary is updated in the background and survives context compaction.
import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const memory = require("../../electron/engine/memory.cjs");
const historyMod = require("../../electron/engine/history.cjs");
const { compactOlderMessages } = require("../../electron/engine/context.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

const mkMsgs = (n) =>
  Array.from({ length: n }, (_, i) => ({ r: i % 2 === 0 ? "u" : "b", text: `message-${i}` }));

describe("per-chat summary", () => {
  it("reopen loads the summary plus recent messages, not the whole chat", () => {
    const msgs = mkMsgs(120);
    const history = memory.buildHistoryFromSessionWithSummary(msgs, {
      summary: "We fixed the login bug and chose SQLite.",
      includeToolMessages: true,
      keepRecent: 24,
    });
    const summaryMsg = history.find((m) => m.role === "system");
    expect(summaryMsg).toBeTruthy();
    expect(summaryMsg.text).toContain("We fixed the login bug and chose SQLite.");
    expect(summaryMsg.pinned).toBe(true);
    // Only the recent 24 messages are included.
    expect(history.filter((m) => m.role !== "system")).toHaveLength(24);
    expect(history.some((m) => m.text === "message-0")).toBe(false);
    expect(history.some((m) => m.text === "message-119")).toBe(true);
  });

  it("summary survives context compaction", () => {
    const summaryMsg = memory.summaryMessage("Earlier decisions: use engine v2.");
    const history = [summaryMsg];
    for (let i = 0; i < 20; i += 1) {
      history.push({ role: "assistant", text: "", toolCalls: [{ id: `r${i}`, name: "read_file", args: { path: `f${i}.txt` } }] });
      history.push({ role: "tool", name: "read_file", toolCallId: `r${i}`, content: "x".repeat(2000) });
    }
    const compacted = compactOlderMessages(history, { keepRecentTools: 2, contextTokens: 1000 });
    const kept = compacted.find((m) => m.role === "system");
    expect(kept).toBeTruthy();
    expect(kept.text).toContain("Earlier decisions: use engine v2.");
    expect(kept.pinned).toBe(true);
  });

  it("runTurn puts convSummary in the model request as a system message", async () => {
    let captured = null;
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ket-mem-sum-"));
    try {
      const res = await runTurn({
        userText: "what did we decide?",
        convSummary: "We decided to use SQLite for sessions.",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "SQLite.", toolCalls: [] };
        }),
      });
      expect(res.ok).toBe(true);
      expect(captured).toBeTruthy();
      const systemTexts = captured.messages
        .filter((m) => m.role === "system")
        .map((m) => String(m.text ?? m.content ?? ""));
      expect(systemTexts.some((t) => t.includes("We decided to use SQLite for sessions."))).toBe(true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("updates the summary in the background without blocking the caller", async () => {
    let release;
    const gate = new Promise((res) => { release = res; });
    const store = { setSummary: vi.fn() };
    const providers = {
      complete: async () => {
        await gate;
        return { text: "Short updated summary." };
      },
    };
    const pending = memory.updateChatSummaryInBackground({
      sessionId: "s-bg",
      session: { msgs: mkMsgs(30), summary: "", summaryUpTo: 0 },
      entry: { url: "http://x", protocol: "openai", model: "m", apiKey: "k" },
      store,
      providers,
    });
    // Caller got a promise immediately; the model call is still pending.
    expect(store.setSummary).not.toHaveBeenCalled();
    release();
    const r = await pending;
    expect(r.ok).toBe(true);
    expect(store.setSummary).toHaveBeenCalledWith("s-bg", "Short updated summary.", 6);
  });
});
