import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const agent = require("../electron/agent.cjs");
const Q = "ask chatgpt what is a mutex";
const bad = (over) => ({ name: "web_consult", args: {}, result: Object.assign({ ok: false, reason: "ChatGPT (web): the message stayed in the input box" }, over || {}) });
describe("named ask fail text", () => {
 it("failed named web_consult gives a loud error with the reason", () => { const r = agent.namedAskFailText(Q, [bad()]); expect(r).toContain("Web AI failed"); expect(r).toContain("stayed in the input box"); });
 it("uses error when there is no reason, and a default when neither", () => { expect(agent.namedAskFailText(Q, [bad({ reason: undefined, error: "boom" })])).toContain("boom"); expect(agent.namedAskFailText(Q, [bad({ reason: undefined })])).toContain("no reason given"); });
 it("login and captcha failures keep their own flow", () => { expect(agent.namedAskFailText(Q, [bad({ needsLogin: true })])).toBe(null); expect(agent.namedAskFailText(Q, [bad({ captcha: true })])).toBe(null); });
 it("a success or a non-web tool gives null", () => { expect(agent.namedAskFailText(Q, [bad({ ok: true })])).toBe(null); expect(agent.namedAskFailText(Q, [{ name: "read_file", result: { ok: false, reason: "x" } }])).toBe(null); });
 it("not a named ask gives null", () => { expect(agent.namedAskFailText("write a python function to reverse a string", [bad()])).toBe(null); });
 it("bad input gives null", () => { expect(agent.namedAskFailText(Q, undefined)).toBe(null); expect(agent.namedAskFailText(Q, [])).toBe(null); expect(agent.namedAskFailText(Q, [null])).toBe(null); expect(agent.namedAskFailText(undefined, [bad()])).toBe(null); });
});
