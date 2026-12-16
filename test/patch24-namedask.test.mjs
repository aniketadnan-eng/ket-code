// PATCH 24 tests - named web AI detection must understand "chat gpt" spellings.
// Tests the REAL functions (no source slicing).
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const path = require("node:path");
const electron = path.resolve(import.meta.dirname, "../electron");
const { detectNamedService } = require(path.join(electron, "tools.cjs"));
const { isPureNamedAsk, namedAskFinalText } = require(path.join(electron, "agent.cjs"));
const { normalizeServiceNames } = require(path.join(electron, "namedask.cjs"));

const IDS = ["gemini", "chatgpt", "zai", "deepseek", "copilot"]; // real ids from tools.cjs web_consult

describe("patch24 normalizeServiceNames", () => {
  it("replaces 'chat gpt' with 'chatgpt'", () => {
    expect(normalizeServiceNames("ask chat gpt what is matrix")).toBe("ask chatgpt what is matrix");
  });
  it("replaces 'chat-gpt' and 'chat_gpt'", () => {
    expect(normalizeServiceNames("ask chat-gpt stuff")).toBe("ask chatgpt stuff");
    expect(normalizeServiceNames("ask chat_gpt stuff")).toBe("ask chatgpt stuff");
  });
  it("is case-insensitive", () => {
    expect(normalizeServiceNames("ask Chat GPT stuff")).toBe("ask chatgpt stuff");
    expect(normalizeServiceNames("ask CHAT-GPT stuff")).toBe("ask chatgpt stuff");
  });
  it("collapses a run of mixed separators (3 spaces)", () => {
    expect(normalizeServiceNames("ask chat   gpt stuff")).toBe("ask chatgpt stuff");
    expect(normalizeServiceNames("ask chat -_ gpt stuff")).toBe("ask chatgpt stuff");
  });
  it("leaves 'chatgpt' unchanged", () => {
    expect(normalizeServiceNames("ask chatgpt stuff")).toBe("ask chatgpt stuff");
  });
  it("leaves 'chat gpt3' unchanged (gpt3 is not whole-word gpt)", () => {
    expect(normalizeServiceNames("chat gpt3")).toBe("chat gpt3");
  });
  it("does not match inside words", () => {
    expect(normalizeServiceNames("batch gpt")).toBe("batch gpt");
    expect(normalizeServiceNames("chat gptx")).toBe("chat gptx");
  });
  it("non-strings return empty string", () => {
    expect(normalizeServiceNames(null)).toBe("");
    expect(normalizeServiceNames(undefined)).toBe("");
    expect(normalizeServiceNames(42)).toBe("");
    expect(normalizeServiceNames({})).toBe("");
  });
});

describe("patch24 detectNamedService", () => {
  it("'ask chat gpt what is matrix' -> chatgpt", () => {
    expect(detectNamedService("ask chat gpt what is matrix", IDS)).toBe("chatgpt");
  });
  it("'ask Chat GPT ...' -> chatgpt", () => {
    expect(detectNamedService("ask Chat GPT what is matrix", IDS)).toBe("chatgpt");
  });
  it("'ask chat-gpt ...' -> chatgpt", () => {
    expect(detectNamedService("ask chat-gpt what is matrix", IDS)).toBe("chatgpt");
  });
  it("'ask chatgpt ...' -> chatgpt", () => {
    expect(detectNamedService("ask chatgpt what is matrix", IDS)).toBe("chatgpt");
  });
  it("'ask chat   gpt ...' (3 spaces) -> chatgpt", () => {
    expect(detectNamedService("ask chat   gpt what is matrix", IDS)).toBe("chatgpt");
  });
  it("two different services -> null", () => {
    expect(detectNamedService("ask gemini and ask chat gpt", IDS)).toBe(null);
  });
  it("'ask chat gpt and ask chatgpt' -> chatgpt (same service after normalization)", () => {
    expect(detectNamedService("ask chat gpt and ask chatgpt", IDS)).toBe("chatgpt");
  });
  it("no ask -> null", () => {
    expect(detectNamedService("i chat gpt a lot", IDS)).toBe(null);
    expect(detectNamedService("ask chatting about gpt", IDS)).toBe(null);
  });
  it("empty / null text -> null", () => {
    expect(detectNamedService("", IDS)).toBe(null);
    expect(detectNamedService(null, IDS)).toBe(null);
  });
});

describe("patch24 isPureNamedAsk", () => {
  it("'ask chat gpt what is matrix' -> true", () => {
    expect(isPureNamedAsk("ask chat gpt what is matrix")).toBe(true);
  });
  it("picture word -> false", () => {
    expect(isPureNamedAsk("ask chat gpt to draw a picture of a cat")).toBe(false);
  });
  it("plain ask still works", () => {
    expect(isPureNamedAsk("ask chatgpt what is matrix")).toBe(true);
  });
});

describe("patch24 namedAskFinalText", () => {
  const wr = { name: "web_consult", shown: true, result: { ok: true, service: "ChatGPT (web)", answer: "X" } };
  it("returns the verbatim answer block for a normalized named ask", () => {
    const out = namedAskFinalText("ask chat gpt what is matrix", [wr]);
    expect(typeof out).toBe("string");
    expect(out.startsWith("**ChatGPT (web) answered (exact text):**")).toBe(true);
  });
  it("follow-up wording -> null", () => {
    expect(namedAskFinalText("ask chat gpt what is matrix then save it to a file", [wr])).toBe(null);
  });
});
