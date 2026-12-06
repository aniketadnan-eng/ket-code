import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { craftConsultPrompt } = require("../electron/webprompt.cjs");
describe("patch23 consult prompt style", () => {
  const p = craftConsultPrompt({ task: "what is a vector" });
  it("P1 keeps the opener, the task and the framing", () => {
    expect(p.startsWith("Hi!")).toBe(true);
    expect(p).toContain("Here's exactly what I need:");
    expect(p).toContain("what is a vector");
    expect(p.trim().endsWith("Thank you so much!")).toBe(true);
  });
  it("P2 asks for a short, plain answer with one example", () => {
    expect(p).toContain("5-year-old");
    expect(p).toContain("one everyday real-life example");
    expect(p).toContain("at most 3 short bullet points");
  });
  it("P3 forbids emojis and extras", () => {
    expect(p).toContain("No emojis");
    expect(p).toContain("no next steps");
  });
  it("P4 the old long-answer pressure is gone", () => {
    expect(p).not.toContain("complete answer");
    expect(p).not.toContain("cut corners");
    expect(p).not.toContain("walk me through");
  });
  it("P5 code gets the full code first, and history and focus still work", () => {
    expect(p).toContain("give the complete code first");
    const q = craftConsultPrompt({ task: "t", focus: "be exact", history: [{ role: "user", text: "earlier question" }] });
    expect(q).toContain("The most important thing: be exact");
    expect(q).toContain("earlier question");
  });
});
