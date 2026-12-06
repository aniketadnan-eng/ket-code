import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
const { toolNote, pickChunk, buildSummaryMessages } = req("../electron/summarize.cjs");
const mkMsgs = (n) => Array.from({ length: n }, (_, i) => ({ r: i % 2 === 0 ? "u" : "b", text: "m" + i }));
const web = (svc, ok) => ({ name: "web_consult", args: { service: svc }, result: { ok } });
describe("patch 21b - web calls are visible to the summary", () => {
  it("N1 a list with one web_consult gives a note naming the service", () => {
    expect(toolNote({ r: "b", text: "x", tools: [web("gemini", true)] })).toBe("[tools: asked gemini]");
  });
  it("N2 a single object (not a list) works too", () => {
    expect(toolNote({ r: "b", text: "x", tools: web("chatgpt", true) })).toBe("[tools: asked chatgpt]");
  });
  it("N3 no tools gives an empty note, also for null", () => {
    expect(toolNote({ r: "b", text: "x" })).toBe("");
    expect(toolNote({ r: "u", text: "x" })).toBe("");
    expect(toolNote(null)).toBe("");
  });
  it("N4 a failed web call says failed", () => {
    expect(toolNote({ r: "b", text: "x", tools: [web("gemini", false)] })).toBe("[tools: asked gemini (failed)]");
  });
  it("N5 another tool is named", () => {
    expect(toolNote({ r: "b", text: "x", tools: [{ name: "read_file" }] })).toBe("[tools: used read_file]");
  });
  it("N6 a bot message with no text but a web call is kept", () => {
    const m = mkMsgs(30);
    m[1] = { r: "b", text: "", tools: [web("gemini", true)] };
    const c = pickChunk(m, 0);
    expect(c.items.length).toBe(6);
    expect(c.items[1].note).toContain("gemini");
  });
  it("N7 the note is placed in front of the message in the summary request", () => {
    const out = buildSummaryMessages("", [{ role: "assistant", text: "done", note: "[tools: asked gemini]" }]);
    expect(out[1].text).toContain("Assistant: [tools: asked gemini] done");
  });
  it("N8 the summarizer is told never to claim something did not happen", () => {
    const out = buildSummaryMessages("", [{ role: "user", text: "hi" }]);
    expect(out[0].text).toContain("Never say something did not happen");
  });
  it("N9 plain messages produce no tools marker", () => {
    const c = pickChunk(mkMsgs(30), 0);
    const out = buildSummaryMessages("", c.items);
    expect(out[1].text).not.toContain("[tools");
  });
});
