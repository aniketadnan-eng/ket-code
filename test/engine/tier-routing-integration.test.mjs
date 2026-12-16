import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runTurn } = require("../../electron/engine/index.cjs");

describe("Item 7: Real Tier Routing & Background Local Critic", () => {
  it("1) Pure chat -> Cloud answers, Local Qwen silent when answer is sound", async () => {
    const events = [];
    const callModel = vi.fn(async () => ({
      text: "The capital of France is Paris.",
      toolCalls: [],
    }));
    const callLocal = vi.fn(async ({ prompt }) => {
      if (prompt && prompt.includes("Review this cloud answer")) {
        return { text: "OK" };
      }
      return { text: '{"intent":"task"}' };
    });

    const res = await runTurn({
      userText: "What is the capital of France?",
      mode: "ask",
      hasTools: false,
      callModel,
      callLocal,
      onEvent: (e) => events.push(e),
    });

    expect(callModel).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Paris");
    expect(res.tier).toBe("cloud");
    expect(res.fallbackFrom).toBeUndefined();
    expect(res.backgroundCorrection).toBeUndefined();
    expect(events.some((e) => e.backgroundCorrection)).toBe(false);
  });

  it("2) Pure chat -> Cloud answers, Local Qwen emits background correction on error", async () => {
    const events = [];
    const callModel = vi.fn(async () => ({
      text: "Array.prototype.sort() does not mutate the array.",
      toolCalls: [],
    }));
    const callLocal = vi.fn(async ({ prompt }) => {
      if (prompt && prompt.includes("Review this cloud answer")) {
        return { text: "ERROR: Array.prototype.sort() mutates the array in place." };
      }
      return { text: '{"intent":"task"}' };
    });

    const res = await runTurn({
      userText: "Does Array.prototype.sort mutate?",
      mode: "ask",
      hasTools: false,
      callModel,
      callLocal,
      onEvent: (e) => events.push(e),
    });

    expect(callModel).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(res.tier).toBe("cloud");
    expect(res.backgroundCorrection).toContain("mutates the array in place");
    expect(events.some((e) => e.backgroundCorrection && e.tier === "local_critic")).toBe(true);
  });

  it("3) Pure chat -> Cloud error/timeout automatically falls back to Local Qwen", async () => {
    const events = [];
    const callModel = vi.fn(async () => {
      throw new Error("Cloud timeout 504");
    });
    const callLocal = vi.fn(async () => ({
      text: "Local Qwen fallback answer.",
    }));

    const res = await runTurn({
      userText: "Explain closures in JS.",
      mode: "ask",
      hasTools: false,
      callModel,
      callLocal,
      onEvent: (e) => events.push(e),
    });

    expect(callModel).toHaveBeenCalledTimes(1);
    expect(callLocal).toHaveBeenCalled();
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Local Qwen fallback answer");
    expect(res.tier).toBe("local");
    expect(res.fallbackFrom).toBe("cloud");
    expect(events.some((e) => e.tier === "local" && e.fallbackFrom === "cloud")).toBe(true);
  });

  it("4) Coding / tool task -> routed directly to Local Qwen, skipping Cloud", async () => {
    const events = [];
    const callModel = vi.fn(async () => ({
      text: "Should not be called for local tool task",
      toolCalls: [],
    }));
    const callLocal = vi.fn(async () => ({
      text: "Edited file locally.",
      toolCalls: [],
    }));

    const res = await runTurn({
      userText: "Fix the bug in src/app.js",
      mode: "code",
      hasTools: true,
      callModel,
      callLocal,
      onEvent: (e) => events.push(e),
    });

    expect(callModel).not.toHaveBeenCalled();
    expect(callLocal).toHaveBeenCalled();
    expect(res.ok).toBe(true);
    expect(res.tier).toBe("local");
    expect(events.some((e) => e.tier === "local")).toBe(true);
  });

  it("5) Large multi-file planning request -> consults Web Consult first, then executes locally", async () => {
    const events = [];
    const callModel = vi.fn(async () => ({ text: "cloud unused", toolCalls: [] }));
    const askWeb = vi.fn(async () => ({
      ok: true,
      text: "Step 1: Update router. Step 2: Update index.",
    }));
    const callLocal = vi.fn(async () => ({
      text: "Executed plan locally.",
      toolCalls: [],
    }));

    const res = await runTurn({
      userText: "Refactor and migrate all modules across files",
      mode: "code",
      hasTools: true,
      isBigTask: true,
      callModel,
      callLocal,
      askWeb,
      onEvent: (e) => events.push(e),
    });

    expect(askWeb).toHaveBeenCalledTimes(1);
    expect(callLocal).toHaveBeenCalled();
    expect(callModel).not.toHaveBeenCalled();
    expect(res.ok).toBe(true);
    expect(res.tier).toBe("local");
    expect(events.some((e) => e.tier === "web_consult")).toBe(true);
  });
});
