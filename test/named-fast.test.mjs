import { describe, it, expect } from "vitest";
const agent = require('../electron/agent.cjs');

const baseOpts = { hasFiles: false, routeMode: "auto", hasChatUrl: false, lastAssistantWasChatGPT: false };

describe("namedFastQuestion - T1 table", () => {
  it("ask chatgpt what is a heap", () => {
    expect(agent.namedFastQuestion("ask chatgpt what is a heap", baseOpts)).toBe("what is a heap");
  });
  it("ask chat gpt what is a heap", () => {
    expect(agent.namedFastQuestion("ask chat gpt what is a heap", baseOpts)).toBe("what is a heap");
  });
  it("ask chatgpt write a python function for fibonacci with a short explanation", () => {
    expect(agent.namedFastQuestion("ask chatgpt write a python function for fibonacci with a short explanation", baseOpts)).toBe("write a python function for fibonacci with a short explanation");
  });
  it("ask chatgpt which is more efficient, a list or a tuple for lookups", () => {
    expect(agent.namedFastQuestion("ask chatgpt which is more efficient, a list or a tuple for lookups", baseOpts)).toBe("which is more efficient, a list or a tuple for lookups");
  });
  it("ask chatgpt explain it like i am 5 - no context", () => {
    expect(agent.namedFastQuestion("ask chatgpt explain it like i am 5", baseOpts)).toBeNull();
  });
  it("ask chatgpt explain it like i am 5 - hasChatUrl only", () => {
    expect(agent.namedFastQuestion("ask chatgpt explain it like i am 5", { ...baseOpts, hasChatUrl: true })).toBeNull();
  });
  it("ask chatgpt explain it like i am 5 - lastAssistantWasChatGPT only", () => {
    expect(agent.namedFastQuestion("ask chatgpt explain it like i am 5", { ...baseOpts, lastAssistantWasChatGPT: true })).toBeNull();
  });
  it("ask chatgpt explain it like i am 5 - both true", () => {
    expect(agent.namedFastQuestion("ask chatgpt explain it like i am 5", { ...baseOpts, hasChatUrl: true, lastAssistantWasChatGPT: true })).toBe("explain it like i am 5");
  });
  it("ask chatgpt that - no context", () => {
    expect(agent.namedFastQuestion("ask chatgpt that", baseOpts)).toBeNull();
  });
  it("ask chatgpt that - both true", () => {
    expect(agent.namedFastQuestion("ask chatgpt that", { ...baseOpts, hasChatUrl: true, lastAssistantWasChatGPT: true })).toBe("that");
  });
  it("ask chatgpt to make a pic of a bird", () => {
    expect(agent.namedFastQuestion("ask chatgpt to make a pic of a bird", baseOpts)).toBeNull();
  });
  it("ask chatgpt draw a diagram of a heap", () => {
    expect(agent.namedFastQuestion("ask chatgpt draw a diagram of a heap", baseOpts)).toBeNull();
  });
  it("ask gemini what is a heap", () => {
    expect(agent.namedFastQuestion("ask gemini what is a heap", baseOpts)).toBeNull();
  });
  it("hey ask chatgpt what is a heap", () => {
    expect(agent.namedFastQuestion("hey ask chatgpt what is a heap", baseOpts)).toBeNull();
  });
  it("what is a heap (not a named ask)", () => {
    expect(agent.namedFastQuestion("what is a heap", baseOpts)).toBeNull();
  });
  it("ask chatgpt (empty)", () => {
    expect(agent.namedFastQuestion("ask chatgpt", baseOpts)).toBeNull();
  });
  it("hasFiles true", () => {
    expect(agent.namedFastQuestion("ask chatgpt what is a heap", { ...baseOpts, hasFiles: true })).toBeNull();
  });
  it("routeMode self", () => {
    expect(agent.namedFastQuestion("ask chatgpt what is a heap", { ...baseOpts, routeMode: "self" })).toBeNull();
  });
  it("ask chatgpt what is a heap and save it to a file (followup)", () => {
    expect(agent.namedFastQuestion("ask chatgpt what is a heap and save it to a file", baseOpts)).toBeNull();
  });
});
