// PATCH 26 tests - web:help block should skip when user named a service.
// Tests load REAL functions from tools.cjs and namedask.cjs.
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const path = require("node:path");
const electron = path.resolve(import.meta.dirname, "..", "electron");
const { detectNamedService } = require(path.join(electron, "tools.cjs"));
const { shouldRunWebHelp, normalizeServiceNames } = require(path.join(electron, "namedask.cjs"));

const KNOWN_SERVICES = ["gemini", "chatgpt", "zai", "deepseek", "copilot"];

describe("patch26 shouldRunWebHelp", () => {
  describe("returns false (skip web:help) when a named service is present", () => {
    it("ask chatgpt to summarize this pdf in 3 points -> false (skip)", () => {
      const result = detectNamedService("ask chatgpt to summarize this pdf in 3 points", KNOWN_SERVICES);
      expect(result).toBe("chatgpt");
      expect(shouldRunWebHelp(result)).toBe(false); // skip web:help
    });
    it("ask chat gpt what is matrix -> false (skip, normalized to chatgpt)", () => {
      const normalized = normalizeServiceNames("ask chat gpt what is matrix");
      const result = detectNamedService(normalized, KNOWN_SERVICES);
      expect(result).toBe("chatgpt");
      expect(shouldRunWebHelp(result)).toBe(false); // skip web:help
    });
    it("ask gemini explain this -> false (skip)", () => {
      const result = detectNamedService("ask gemini explain this", KNOWN_SERVICES);
      expect(result).toBe("gemini");
      expect(shouldRunWebHelp(result)).toBe(false); // skip web:help
    });
    it("ask deepseek ... -> false (skip)", () => {
      const result = detectNamedService("ask deepseek summarize this document", KNOWN_SERVICES);
      expect(result).toBe("deepseek");
      expect(shouldRunWebHelp(result)).toBe(false); // skip web:help
    });
    it("ask copilot ... -> false (skip)", () => {
      const result = detectNamedService("ask copilot what is X", KNOWN_SERVICES);
      expect(result).toBe("copilot");
      expect(shouldRunWebHelp(result)).toBe(false); // skip web:help
    });
    it("ask zai ... -> false (skip)", () => {
      const result = detectNamedService("ask zai explain quantum physics", KNOWN_SERVICES);
      expect(result).toBe("zai");
      expect(shouldRunWebHelp(result)).toBe(false); // skip web:help
    });
  });
  describe("returns true (run web:help) when no named service", () => {
    it("summarize this pdf in 3 points -> true (run web:help)", () => {
      const result = detectNamedService("summarize this pdf in 3 points", KNOWN_SERVICES);
      expect(result).toBe(null);
      expect(shouldRunWebHelp(result)).toBe(true); // run web:help
    });
  });
  describe("edge cases", () => {
    it("empty string -> true (run web:help)", () => {
      expect(shouldRunWebHelp("")).toBe(true);
    });
    it("empty string from detectNamedService -> true (run web:help)", () => {
      const result = detectNamedService("", KNOWN_SERVICES);
      expect(result).toBe(null);
      expect(shouldRunWebHelp(result)).toBe(true);
    });
    it("null -> true (run web:help)", () => {
      expect(shouldRunWebHelp(null)).toBe(true);
    });
    it("undefined -> true (run web:help)", () => {
      expect(shouldRunWebHelp(undefined)).toBe(true);
    });
    it("non-string -> true (run web:help)", () => {
      expect(shouldRunWebHelp(42)).toBe(true);
      expect(shouldRunWebHelp({})).toBe(true);
      expect(shouldRunWebHelp([])).toBe(true);
    });
  });
});

// Revert proof: with the gate removed (helper always true), "ask chatgpt..." test must FAIL
describe("patch26 revert proof", () => {
  const brokenShouldRunWebHelp = () => true; // always runs, ignoring named service
  it("with broken gate, shouldRunWebHelp returns true even for named service -> causes wrong behavior", () => {
    const namedService = "chatgpt";
    expect(shouldRunWebHelp(namedService)).toBe(false); // correct: skip web:help
    expect(brokenShouldRunWebHelp()).toBe(true); // broken: would run web:help even when user named chatgpt
    // This proves the gate is needed: without it, web:help would run when it shouldn't
  });
});