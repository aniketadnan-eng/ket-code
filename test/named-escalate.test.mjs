import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const agent = require("../electron/agent.cjs");
const pick = agent.namedEscalateTarget;
describe("named escalate target (PATCH 31)", () => {
 it("a pure named ask returns the named service", () => { expect(pick("ask chatgpt what is a mutex", "chatgpt")).toBe("chatgpt"); });
 it("a named ask with a different service keeps that service id", () => { expect(pick("ask gemini what is 2+2", "gemini")).toBe("gemini"); });
 it("a non-named ask gives null even with a service id", () => { expect(pick("write a python function to reverse a string", "chatgpt")).toBe(null); });
 it("empty, null and undefined service ids give null", () => { expect(pick("ask chatgpt what is a mutex", "")).toBe(null); expect(pick("ask chatgpt what is a mutex", null)).toBe(null); expect(pick("ask chatgpt what is a mutex", undefined)).toBe(null); });
 it("a non-string service id gives null", () => { expect(pick("ask chatgpt what is a mutex", 5)).toBe(null); expect(pick("ask chatgpt what is a mutex", {})).toBe(null); });
 it("non-string user text gives null", () => { expect(pick(undefined, "chatgpt")).toBe(null); expect(pick(null, "chatgpt")).toBe(null); expect(pick(42, "chatgpt")).toBe(null); expect(pick({}, "chatgpt")).toBe(null); });
 it("the function is exported", () => { expect(typeof pick).toBe("function"); });
});
