import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = new URL("..", import.meta.url);
const { makeStreamGuard, stripToolXml, ToolCallTagFilter } = require("../electron/breakers.cjs");

function collect(guard) {
  const out = [];
  return { out, guard: makeStreamGuard({ emit: (ev) => ev.token && out.push(ev.token), stripToolTags: guard }) };
}

describe("XML leak: raw tool markup never reaches the visible stream", () => {
  it("strips a whole <function_calls> block even when tools are ON (stripToolTags false)", () => {
    const { out, guard } = collect(false);
    guard.onEvent({ text: "Let me check that." });
    guard.onEvent({ text: '<function_calls><invoke name="read_file">{"path":"a.js"}</invoke></function_calls>' });
    guard.onEvent({ text: " Done." });
    const visible = out.join("");
    expect(visible).toBe("Let me check that. Done.");
    expect(visible).not.toMatch(/function_calls|<invoke/);
  });

  it("never shows a partial tag split across deltas", () => {
    const { out, guard } = collect(false);
    for (const piece of ["before ", "<func", "tion_calls>", '{"a":1}', "</function_", "calls>", " after"]) guard.onEvent({ text: piece });
    expect(out.join("")).toBe("before  after");
  });

  it("also drops <tool_call>, <invoke> and <function=...> forms", () => {
    const { out, guard } = collect(false);
    guard.onEvent({ text: "a" });
    guard.onEvent({ text: '<tool_call>{"name":"x"}</tool_call>' });
    guard.onEvent({ text: '<invoke name="y">1</invoke>' });
    guard.onEvent({ text: "<function=run_command>" });
    guard.onEvent({ text: "b" });
    expect(out.join("")).toBe("ab");
  });

  it("an unclosed block cannot swallow the rest of the reply forever", () => {
    const { out, guard } = collect(false);
    guard.onEvent({ text: "start " });
    guard.onEvent({ text: "<function_calls>" + "x".repeat(7000) });
    guard.onEvent({ text: "\nthe real answer" });
    expect(out.join("")).toContain("the real answer");
  });

  it("keeps the raw text available for text-mode tool parsing", () => {
    const f = new ToolCallTagFilter();
    const shown = f.feed('x<tool_call>{"name":"run_command"}</tool_call>y') + f.flush();
    expect(shown).toBe("xy");
  });

  it("stripToolXml cleans a finished report in one call", () => {
    expect(stripToolXml('done <function_calls><invoke name="a">1</invoke></function_calls> ok')).toBe("done  ok");
  });
});

describe("XML leak: the guard names the failure for a retry", () => {
  it("checkAntiFabrication flags raw XML so the turn retries instead of showing it", () => {
    const { checkAntiFabrication } = require("../electron/breakers.cjs");
    const r = checkAntiFabrication('<function_calls><invoke name="x"></invoke></function_calls>', null, { toolsEnabled: true });
    expect(r).toBeTruthy();
    expect(r.guard).toBe("XML");
  });
});
