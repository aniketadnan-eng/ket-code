import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const agent = require("../electron/agent.cjs");
const good = (extra) => ({ name: "web_consult", shown: true, result: Object.assign({ ok: true, service: "ChatGPT", answer: "first line\n\n    indented()" }, extra || {}) });
const Q = "ask chatgpt write a python function to reverse a string";
describe("patch 18 - named ask ends after the verbatim web answer", () => {
  it("T1 pure named ask with a shown ok answer returns the answer text", () => {
    const r = agent.namedAskFinalText(Q, [good()]);
    expect(typeof r).toBe("string");
    expect(r).toContain("first line\n\n    indented()");
    expect(r).toContain("ChatGPT");
  });
  it("T2 answer not shown yet returns null", () => {
    expect(agent.namedAskFinalText(Q, [Object.assign({}, good(), { shown: false })])).toBe(null);
  });
  it("T3 failed web call returns null", () => {
    expect(agent.namedAskFinalText(Q, [good({ ok: false })])).toBe(null);
  });
  it("T4 not a named ask returns null", () => {
    expect(agent.namedAskFinalText("write a python function to reverse a string", [good()])).toBe(null);
  });
  it("T5 named ask with a follow-up task returns null", () => {
    expect(agent.namedAskFinalText("ask chatgpt what is a mutex, then save it to a file", [good()])).toBe(null);
  });
  it("T6 duplicateSkipped result returns null", () => {
    expect(agent.namedAskFinalText(Q, [good({ duplicateSkipped: true })])).toBe(null);
  });
  it("T7 picture request returns null", () => {
    expect(agent.namedAskFinalText("ask chatgpt to draw a picture of a cat", [good()])).toBe(null);
  });
  it("T8 bad inputs do not throw and return null", () => {
    expect(agent.namedAskFinalText(Q, undefined)).toBe(null);
    expect(agent.namedAskFinalText(Q, [])).toBe(null);
    expect(agent.namedAskFinalText(Q, [null])).toBe(null);
    expect(agent.namedAskFinalText(undefined, [good()])).toBe(null);
  });
  it("T9 a different tool result returns null", () => {
    expect(agent.namedAskFinalText(Q, [{ name: "read_file", shown: true, result: { ok: true, answer: "x" } }])).toBe(null);
  });
  it("T10 missing service name falls back to Web AI", () => {
    const r = agent.namedAskFinalText(Q, [good({ service: undefined })]);
    expect(r).toContain("Web AI answered");
  });
});
