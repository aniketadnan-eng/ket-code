// Ket memory part 3: searchable archive of past chats with a search tool.
import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const memory = require("../../electron/engine/memory.cjs");
const { ENGINE_TOOL_DEFS } = require("../../electron/engine/tools.cjs");
const { evaluatePolicy } = require("../../electron/engine/policy.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-archive-"));

function seed(dataDir) {
  const data = {
    s1: {
      id: "s1",
      title: "Database choice",
      mode: 0,
      createdAt: 1,
      updatedAt: 30,
      summary: "We picked SQLite for local sessions.",
      msgs: [{ r: "u", text: "Should we use SQLite or Postgres?" }, { r: "b", text: "SQLite is enough." }],
    },
    s2: {
      id: "s2",
      title: "Study plan",
      mode: 1,
      createdAt: 2,
      updatedAt: 20,
      msgs: [{ r: "u", text: "Make a CSE173 revision plan" }, { r: "b", text: "Review graphs on Monday." }],
    },
    s3: {
      id: "s3",
      title: "Tauri build error",
      mode: 0,
      createdAt: 3,
      updatedAt: 10,
      msgs: [{ r: "u", text: "The build fails with error TS2304" }, { r: "b", text: "Install the missing types." }],
    },
  };
  fs.writeFileSync(path.join(dataDir, "sessions.json"), JSON.stringify(data), "utf8");
}

describe("chat archive search", () => {
  it("searches past chats by title, summary and message text with snippets", () => {
    const dataDir = tmp();
    try {
      seed(dataDir);
      const r = memory.searchChats("sqlite", { dataDir });
      expect(r.ok).toBe(true);
      expect(r.results.length).toBeGreaterThanOrEqual(1);
      expect(r.results[0].sessionId).toBe("s1");
      expect(r.results[0].snippet.toLowerCase()).toContain("sqlite");

      const byMsg = memory.searchChats("TS2304", { dataDir });
      expect(byMsg.results[0].sessionId).toBe("s3");

      const byTitle = memory.searchChats("study plan", { dataDir });
      expect(byTitle.results[0].sessionId).toBe("s2");

      const none = memory.searchChats("quantum banana", { dataDir });
      expect(none.results).toEqual([]);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("works with a live SessionStore-like object", () => {
    const dataDir = tmp();
    try {
      seed(dataDir);
      const data = JSON.parse(fs.readFileSync(path.join(dataDir, "sessions.json"), "utf8"));
      const sessions = {
        data,
        list: () => Object.values(data).map(({ msgs, ...rest }) => rest),
        get: (id) => data[id] ?? null,
      };
      const r = memory.searchChats("Monday", { sessions });
      expect(r.results[0].sessionId).toBe("s2");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("exposes a read-only search_chats tool and runs it through the engine", async () => {
    const dataDir = tmp();
    const ws = tmp();
    try {
      seed(dataDir);
      expect(ENGINE_TOOL_DEFS.some((t) => t.name === "search_chats")).toBe(true);
      const policy = evaluatePolicy({ toolName: "search_chats", args: { query: "sqlite" }, mode: "plan" });
      expect(policy.decision).toBe("allow");

      let step = 0;
      const res = await runTurn({
        userText: "what did we decide about the database before",
        mode: "auto",
        sessionId: "archive-tool",
        dataDir,
        settings: { projects: { current: ws } },
        homeDir: ws,
        ctx: { dataDir },
        callModel: vi.fn(async () => {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "q1", name: "search_chats", args: { query: "sqlite" } }],
            };
          }
          return { text: "We chose SQLite.", toolCalls: [] };
        }),
      });
      expect(res.ok).toBe(true);
      expect(res.toolResults[0].result.ok).toBe(true);
      expect(res.toolResults[0].result.results[0].sessionId).toBe("s1");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
