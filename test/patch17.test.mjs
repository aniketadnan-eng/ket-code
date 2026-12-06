import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const agent = require("../electron/agent.cjs");
const { toolDefs } = require("../electron/tools.cjs");
const mk = () => ({ tools: ["web_image", "web_consult"], excluded: [], directives: ["WEB-FIRST ROUTING: image requests must go through web_image - you cannot generate images yourself.", "WEB-FIRST ROUTING: for the long-text part, call web_consult once with a brief."] });
const named = (d) => d.indexOf("NAMED WEB AI") === 0;
describe("patch17 named web ask routing", () => {
  it("T1 plain named ask is detected", () => {
    expect(agent.isPureNamedAsk("ask chatgpt write a python function to reverse a string, with a for loop version too")).toBe(true);
  });
  it("T2 picture words turn it off", () => {
    expect(agent.isPureNamedAsk("ask chatgpt draw a cat")).toBe(false);
    expect(agent.isPureNamedAsk("ask gemini make a logo for my shop")).toBe(false);
  });
  it("T3 not a named ask", () => {
    expect(agent.isPureNamedAsk("write a python function")).toBe(false);
    expect(agent.isPureNamedAsk("hi what is 2+2 ask gemini")).toBe(false);
    expect(agent.isPureNamedAsk("")).toBe(false);
    expect(agent.isPureNamedAsk(undefined)).toBe(false);
  });
  it("T4 gpt alias and case", () => {
    expect(agent.isPureNamedAsk("ask gpt what is 120+9")).toBe(true);
    expect(agent.isPureNamedAsk("  Ask ChatGPT explain eigenvectors")).toBe(true);
  });
  it("T5 apply drops image tools and directives", () => {
    const r = agent.applyNamedAsk(mk());
    expect(r.tools).toEqual(["web_consult"]);
    expect(r.excluded).toContain("web_image");
    expect(r.excluded).toContain("web_generate_code");
    expect(r.directives.some((d) => d.indexOf("WEB-FIRST ROUTING: image") === 0)).toBe(false);
    expect(r.directives.filter(named).length).toBe(1);
  });
  it("T6 apply is idempotent", () => {
    const r = mk();
    r.excluded = ["web_image"];
    agent.applyNamedAsk(r);
    agent.applyNamedAsk(r);
    expect(r.excluded.filter((n) => n === "web_image").length).toBe(1);
    expect(r.directives.filter(named).length).toBe(1);
  });
  it("T7 unrelated directives survive", () => {
    const r = agent.applyNamedAsk(mk());
    expect(r.directives.some((d) => d.indexOf("long-text part") >= 0)).toBe(true);
  });
  it("T8 real tool list loses web_image but keeps web_consult", () => {
    const before = toolDefs({ excludeNames: [] }).map((t) => t.name);
    expect(before).toContain("web_image");
    const route = agent.applyNamedAsk(mk());
    const after = toolDefs({ excludeNames: route.excluded }).map((t) => t.name);
    expect(after).not.toContain("web_image");
    expect(after).not.toContain("web_generate_code");
    expect(after).toContain("web_consult");
  });
});
