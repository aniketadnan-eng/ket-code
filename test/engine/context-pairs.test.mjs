import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { compactOlderMessages, contextTokensFor, budgetCharsForContext } = require("../../electron/engine/context.cjs");

describe("Item 4: context compaction keeps tool call/result pairs", () => {
  it("does not drop a tool result while keeping its assistant tool call", () => {
    const msgs = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", args: { path: "a.js" } }] },
      { role: "tool", toolCallId: "c1", name: "read_file", content: "x".repeat(5000) },
      { role: "assistant", content: "done" },
    ];
    const out = compactOlderMessages(msgs, { contextTokens: 1000 });
    // assistant with toolCalls remains
    expect(out.some((m) => m.role === "assistant" && Array.isArray(m.toolCalls))).toBe(true);
    // corresponding tool result remains
    expect(out.some((m) => m.role === "tool" && m.toolCallId === "c1")).toBe(true);
  });

  it("per-model context limit drives the budget", () => {
    const local = { url: "http://127.0.0.1:8080/v1", contextTokens: 8192 };
    const cloud = { url: "https://api.example.com/v1", contextTokens: 4096 };
    expect(contextTokensFor(local)).toBe(8192);
    expect(contextTokensFor(cloud)).toBe(4096);
    expect(budgetCharsForContext(8192)).toBeGreaterThan(budgetCharsForContext(4096));
  });
});
