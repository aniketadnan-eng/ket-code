import { describe, it, expect } from "vitest";
import tiers from "../electron/engine/effort-tiers.cjs";

describe("effort-tiers: provider detection", () => {
  it("sniffs known model families", () => {
    expect(tiers.detectProvider("claude-3-7-sonnet", null)).toBe("anthropic");
    expect(tiers.detectProvider("gemini-2.0-flash", null)).toBe("gemini");
    expect(tiers.detectProvider("gpt-4o", null)).toBe("openai");
    expect(tiers.detectProvider("grok-2", null)).toBe("grok");
    expect(tiers.detectProvider("deepseek-chat", null)).toBe("deepseek");
    expect(tiers.detectProvider("qwen2.5-7b", null)).toBe("ollama");
  });
  it("lets an explicit provider arg win", () => {
    expect(tiers.detectProvider("gpt-4o", "gemini")).toBe("gemini");
  });
});

describe("effort-tiers: provider-gated fields", () => {
  it("gemini fast emits top_k and never temperature 0", () => {
    const r = tiers.buildTierParams("fast", { provider: "gemini", coderModelName: "gemini-2.0" });
    expect(r.params.top_k).toBe(20);
    expect(r.params.temperature).toBe(0.7);
    expect(r.params.reasoning_effort).toBeUndefined();
  });
  it("openai fast omits top_k", () => {
    const r = tiers.buildTierParams("fast", { provider: "openai", coderModelName: "gpt-4o" });
    expect(r.params.top_k).toBeUndefined();
    expect(r.params.temperature).toBe(0.7);
    expect(r.params.presence_penalty).toBe(1.5);
  });
  it("anthropic debug uses a thinking block, not reasoning_effort", () => {
    const r = tiers.buildTierParams("debug", { provider: "anthropic", coderModelName: "claude-3-opus" });
    expect(r.params.thinking).toEqual({ type: "enabled", budget_tokens: 1536 });
    expect(r.params.reasoning_effort).toBeUndefined();
  });
  it("gemini deep emits reasoning_budget_tokens + large max_tokens", () => {
    const r = tiers.buildTierParams("deep", { provider: "gemini", coderModelName: "gemini-2.0" });
    expect(r.params.reasoning_budget_tokens).toBe(4096);
    expect(r.params.max_tokens).toBe(12288);
  });
  it("edit tier requests low reasoning effort", () => {
    const r = tiers.buildTierParams("edit", { provider: "openai", coderModelName: "gpt-4o" });
    expect(r.params.reasoning_effort).toBe("low");
    expect(r.params.max_tokens).toBe(4096);
  });
});

describe("effort-tiers: never temperature 0", () => {
  it("drops an explicit temperature:0 override", () => {
    const r = tiers.buildTierParams("deep", { provider: "openai", coderModelName: "gpt-4o", overrides: { temperature: 0 } });
    expect(r.params.temperature).toBeUndefined();
  });
});

describe("effort-tiers: routing", () => {
  it("maps signals to tiers", () => {
    expect(tiers.routeEffort("fix the failing test")).toBe("debug");
    expect(tiers.routeEffort("rename this symbol")).toBe("edit");
    expect(tiers.routeEffort("research the architecture")).toBe("deep");
    expect(tiers.routeEffort("just say hi")).toBe("fast");
  });
});
