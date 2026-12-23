import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { budgetForTurn, reasoningEffortForTurn, CONCISE_CHAT_MAX_TOKENS } = require("../../electron/engine/performance.cjs");

describe("adaptive generation budget", () => {
  it("caps ordinary chat output for quicker local responses", () => {
    expect(budgetForTurn({ configured: 8192, intent: "chat", userText: "What is a hash table?" })).toBe(CONCISE_CHAT_MAX_TOKENS);
  });
  it("respects a lower user-selected ceiling", () => {
    expect(budgetForTurn({ configured: 512, intent: "chat", userText: "Explain this briefly" })).toBe(512);
  });
  it("does not cap coding/task turns", () => {
    expect(budgetForTurn({ configured: 8192, intent: "task", userText: "Implement this feature" })).toBe(8192);
  });
  it("falls back to a 2048 token ceiling when no configured value is given", () => {
    expect(budgetForTurn({ intent: "task", userText: "Implement this feature" })).toBe(2048);
  });
  it("preserves requested long-form answers", () => {
    expect(budgetForTurn({ configured: 8192, intent: "chat", userText: "Write a detailed guide" })).toBe(8192);
    expect(reasoningEffortForTurn({ intent: "chat", userText: "Explain React hooks in detail" })).toBe("low");
  });
  it("uses low for casual chat, none for normal tool steps, and reserves medium/high for explicit planning/debugging", () => {
    expect(reasoningEffortForTurn({ intent: "chat", userText: "What is a hash table?" })).toBe("low");
    expect(reasoningEffortForTurn({ intent: "task", userText: "Fix this bug" })).toBe("none");
    expect(reasoningEffortForTurn({ intent: "task", userText: "Plan a multi-file refactor across the project" })).toBe("medium");
    expect(reasoningEffortForTurn({ intent: "task", userText: "Debug this failing test and find the root cause" })).toBe("medium");
    expect(reasoningEffortForTurn({ intent: "task", userText: "Deeply analyze and fix this bug" })).toBe("high");
  });
});
