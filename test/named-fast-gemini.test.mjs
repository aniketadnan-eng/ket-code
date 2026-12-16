import { describe, it, expect } from "vitest";
const agent = require(process.env.KET_TEST_AGENT || "../electron/agent.cjs");

const baseOpts = { hasFiles: false, routeMode: "auto" };

describe("namedFastGemini - basic cases", () => {
  it("ask gemini what is a heap", () => {
    expect(agent.namedFastGemini("ask gemini what is a heap", baseOpts)).toBe("what is a heap");
  });
  it("Ask Gemini: what is a heap", () => {
    expect(agent.namedFastGemini("Ask Gemini: what is a heap", baseOpts)).toBe("what is a heap");
  });
  it("ask gemini to explain heaps", () => {
    expect(agent.namedFastGemini("ask gemini to explain heaps", baseOpts)).toBe("explain heaps");
  });
  it("ask gemini, what is a heap", () => {
    expect(agent.namedFastGemini("ask gemini, what is a heap", baseOpts)).toBe("what is a heap");
  });
  it("ask chatgpt what is a heap gives null", () => {
    expect(agent.namedFastGemini("ask chatgpt what is a heap", baseOpts)).toBeNull();
  });
  it("hey ask gemini what is a heap gives null", () => {
    expect(agent.namedFastGemini("hey ask gemini what is a heap", baseOpts)).toBeNull();
  });
  it("hasFiles true gives null", () => {
    expect(agent.namedFastGemini("ask gemini what is a heap", { ...baseOpts, hasFiles: true })).toBeNull();
  });
  it("routeMode self gives null", () => {
    expect(agent.namedFastGemini("ask gemini what is a heap", { ...baseOpts, routeMode: "self" })).toBeNull();
  });
  it("picture ask gives null", () => {
    expect(agent.namedFastGemini("ask gemini draw a picture of a cat", baseOpts)).toBeNull();
  });
  it("empty body gives null", () => {
    expect(agent.namedFastGemini("ask gemini", baseOpts)).toBeNull();
  });
  it("short bare reference gives null (explain it like i am 5)", () => {
    expect(agent.namedFastGemini("ask gemini explain it like i am 5", baseOpts)).toBeNull();
  });
  it("body longer than 8 words with 'it' gives string", () => {
    const longBody = "ask gemini which is more efficient a list or a tuple for lookups in python";
    expect(agent.namedFastGemini(longBody, baseOpts)).toBe("which is more efficient a list or a tuple for lookups in python");
  });
  it("NAMED_FAST kill switch gives null", () => {
    const original = process.env.KET_NAMED_FAST;
    process.env.KET_NAMED_FAST = "0";
    try {
      expect(agent.namedFastGemini("ask gemini what is a heap", baseOpts)).toBeNull();
    } finally {
      if (original === undefined) delete process.env.KET_NAMED_FAST; else process.env.KET_NAMED_FAST = original;
    }
  });
  it("KET_NAMED_FAST=0 gives null", () => {
    const original = process.env.KET_NAMED_FAST;
    process.env.KET_NAMED_FAST = "0";
    try {
      expect(agent.namedFastGemini("ask gemini what is a heap", baseOpts)).toBeNull();
    } finally {
      if (original === undefined) delete process.env.KET_NAMED_FAST; else process.env.KET_NAMED_FAST = original;
    }
  });
  it("namedFastQuestion on gemini still gives null (ChatGPT behavior unchanged)", () => {
    expect(agent.namedFastQuestion("ask gemini what is a heap", baseOpts)).toBeNull();
  });
});
