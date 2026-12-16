import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const agent = require("../electron/agent.cjs");
const Q = "ask chatgpt to do it";
describe("named ask no-call text", () => {
 it("pure named ask with no tool call gives a loud error", () => { const r = agent.namedAskNoCallText(Q, [], []); expect(typeof r).toBe("string"); expect(r).toContain("Web AI failed"); expect(r).toContain("Nothing was answered by a web AI"); });
 it("a web_consult call in this turn gives null", () => { expect(agent.namedAskNoCallText(Q, [], [{ name: "web_consult" }])).toBe(null); });
 it("a failed web_consult result is left to namedAskFailText", () => { expect(agent.namedAskNoCallText(Q, [{ name: "web_consult", result: { ok: false } }], [])).toBe(null); });
 it("other tools without web_consult still give a loud error", () => { expect(typeof agent.namedAskNoCallText(Q, [{ name: "web_fetch", result: { ok: true } }], [])).toBe("string"); });
 it("not a named ask gives null", () => { expect(agent.namedAskNoCallText("what is a heap", [], [])).toBe(null); });
 it("bad input is safe", () => { expect(agent.namedAskNoCallText(undefined, [], [])).toBe(null); expect(typeof agent.namedAskNoCallText(Q, undefined, undefined)).toBe("string"); });
 it("is exported as a function", () => { expect(typeof agent.namedAskNoCallText).toBe("function"); });
});
