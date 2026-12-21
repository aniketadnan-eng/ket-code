import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { classifyIntent } = require("../../electron/engine/router.cjs");
const { pickWorker } = require("../../electron/engine/strategy.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");
const { createCloudHealth } = require("../../electron/engine/cloud-reliability.cjs");

const PHRASE_TABLE = [
  // Pure greetings -> local chat
  { text: "hi", expectedWorker: "local" },
  { text: "hello!", expectedWorker: "local" },
  { text: "hey", expectedWorker: "local" },
  { text: "thanks", expectedWorker: "local" },
  { text: "good morning", expectedWorker: "local" },
  // Clear coding tasks -> cloud coder in Auto
  { text: "fix the bug in src/app.jsx", expectedWorker: "cloud" },
  { text: "refactor electron/engine/index.cjs", expectedWorker: "cloud" },
  { text: "run npm test", expectedWorker: "cloud" },
  { text: "write a function to parse dates", expectedWorker: "cloud" },
  { text: "rename foo to bar across files", expectedWorker: "cloud" },
  { text: "install vitest", expectedWorker: "cloud" },
  { text: "delete unused dead code", expectedWorker: "cloud" },
  { text: "debug this exception", expectedWorker: "cloud" },
  { text: "edit package.json", expectedWorker: "cloud" },
  { text: "check ```js\nconst x = 1;\n```", expectedWorker: "cloud" },
  { text: "open README.md", expectedWorker: "cloud" },
  { text: "grep for createToolGateway", expectedWorker: "cloud" },
  { text: "implement retry logic", expectedWorker: "cloud" },
  // Vague / ambiguous first messages -> uncertain -> cloud in Auto
  { text: "make it nicer", expectedWorker: "cloud" },
  { text: "what about the second option", expectedWorker: "cloud" },
  { text: "can you handle that", expectedWorker: "cloud" },
  { text: "looks off somehow", expectedWorker: "cloud" },
  { text: "why is this slow", expectedWorker: "cloud" },
  // Attachments & tool history always force task -> cloud in Auto
  { text: "explain", hasAttachments: true, expectedWorker: "cloud" },
  { text: "ok", hasHistory: true, hasHistoryWithTools: true, expectedWorker: "cloud" },
  { text: "continue", hasHistory: true, lastAssistantEndedWithToolCall: true, expectedWorker: "cloud" },
  // Confirmations with history
  { text: "yes", hasHistory: true, lastAssistantText: "Should I apply the edit?", expectedWorker: "cloud" },
  { text: "go ahead", hasHistory: true, lastAssistantText: "Ready to update?", expectedWorker: "cloud" },
];

describe("hybrid routing (classifyIntent + pickWorker)", () => {
  it.each(PHRASE_TABLE)("routes %j to %s in Auto strategy", async (row) => {
    const route = await classifyIntent({
      userText: row.text,
      hasHistory: Boolean(row.hasHistory),
      lastAssistantText: row.lastAssistantText || "",
      hasAttachments: Boolean(row.hasAttachments),
      hasHistoryWithTools: Boolean(row.hasHistoryWithTools),
      lastAssistantEndedWithToolCall: Boolean(row.lastAssistantEndedWithToolCall),
      callLocal: null,
    });
    const decision = pickWorker({
      strategy: "auto",
      intent: route.intent,
      uncertain: Boolean(route.uncertain),
      hasAttachments: Boolean(row.hasAttachments),
      hasHistoryWithTools: Boolean(row.hasHistoryWithTools),
      lastAssistantEndedWithToolCall: Boolean(row.lastAssistantEndedWithToolCall),
      cloudReady: true,
      localReady: true,
    });
    expect(decision.worker).toBe(row.expectedWorker);
  });

  it("runTurn Auto sends vague first message to cloud mock and greeting to local mock", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ket-hybrid-"));
    try {
      const localEntry = { id: "local", url: "http://127.0.0.1:8080/v1", model: "local-qwen", local: true };
      const cloudEntry = { id: "cloud", url: "https://cloud.example/v1", model: "cloud-coder", local: false };
      let cloudCalls = 0;
      let localCalls = 0;
      const makeCaller = ([entry]) => async () => {
        if (entry.local) {
          localCalls += 1;
          return { text: "local reply", toolCalls: [] };
        }
        cloudCalls += 1;
        return { text: "cloud reply", toolCalls: [] };
      };
      const baseOpts = {
        mode: "auto",
        projectDir: ws,
        entries: [cloudEntry, localEntry],
        settings: { pipeline: { strategy: "auto", maxSteps: 5 }, skills: { enabled: false } },
        cloudHealth: createCloudHealth(),
        callModel: async () => ({ text: "fallback", toolCalls: [] }),
        makeCaller,
        ctx: {
          projectDir: ws,
          roleEntry: (r) => ({ coder: cloudEntry, chat: localEntry, local: localEntry }[r] || null),
        },
      };

      const vagueRes = await runTurn({ ...baseOpts, userText: "make it feel cleaner" });
      expect(vagueRes.tier).toBe("cloud");
      expect(cloudCalls).toBe(1);
      expect(localCalls).toBe(0);

      const greetRes = await runTurn({ ...baseOpts, userText: "hi" });
      expect(greetRes.intent).toBe("chat");
      expect(greetRes.text).toMatch(/ready/i);
      expect(cloudCalls).toBe(1);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
