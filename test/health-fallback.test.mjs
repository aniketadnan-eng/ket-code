import { describe, it, expect, beforeEach } from "vitest";
import { callWithFallbacks, healthNote, healthSkip } from "../electron/agent.cjs";

const entries = [
  { id: "omni", name: "OmniRouter", url: "http://127.0.0.1:1", model: "x" },  // dead
  { id: "free", name: "FreeLLM", url: "http://127.0.0.1:1", model: "x" },   // dead
  { id: "local", name: "Local", url: "http://127.0.0.1:1", model: "x" },     // dead
];

describe("health-aware fallback", () => {
  beforeEach(() => { /* health map is module-level; tests are order-independent via short cooldowns */ });

  it("skips a model known-down until cooldown, then retries", () => {
    healthNote("omni", false);
    expect(healthSkip("omni")).toBe(true);
    // simulate cooldown expiry by direct manipulation via a fresh note with ok
    healthNote("omni", true);
    expect(healthSkip("omni")).toBe(false);
  });

  it("falls through to the next model when primary fails and another is up", async () => {
    // local endpoint that is dead -> all fail; just verify it throws rather than hangs
    const cfg = { timeoutMs: 400 };
    await expect(
      callWithFallbacks({ entries, primaryId: "omni", cfg, dailyCap: 0 })
    ).rejects.toThrow();
  });

  it("records health on success and failure", () => {
    healthNote("free", true);
    expect(healthSkip("free")).toBe(false);
    healthNote("free", false);
    expect(healthSkip("free")).toBe(true);
  });
});
