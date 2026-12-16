// KetCode PATCH 22 - ChatGPT one chat per Ket session: URL parsing helpers.
// Behavior tests of the real electron/chaturl.cjs module.
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const req = createRequire(import.meta.url);

describe("patch 22 - chatUrlFromPage / sameChatPage", () => {
  it("A1 accepts a valid /c/<id> url and strips hash and query", () => {
    const { chatUrlFromPage } = req("../electron/chaturl.cjs");
    expect(chatUrlFromPage("https://chatgpt.com/c/abc12345")).toBe("https://chatgpt.com/c/abc12345");
    expect(chatUrlFromPage("https://chatgpt.com/c/abc12345#frag")).toBe("https://chatgpt.com/c/abc12345");
    expect(chatUrlFromPage("https://chatgpt.com/c/abc12345?x=1")).toBe("https://chatgpt.com/c/abc12345");
    expect(chatUrlFromPage("https://chatgpt.com/c/AbC-123-XY")).toBe("https://chatgpt.com/c/AbC-123-XY");
    expect(chatUrlFromPage("https://chatgpt.com/c/AbC-123_XY")).toBe(""); // underscore is not allowed in an id
  });

  it("A2 rejects non /c/<id> urls", () => {
    const { chatUrlFromPage } = req("../electron/chaturl.cjs");
    expect(chatUrlFromPage("https://chatgpt.com/")).toBe("");
    expect(chatUrlFromPage("https://chatgpt.com/auth/login")).toBe("");
    expect(chatUrlFromPage("https://chatgpt.com/c/")).toBe("");
    expect(chatUrlFromPage("https://chatgpt.com/c/short1")).toBe(""); // 6 chars < 8
    expect(chatUrlFromPage("https://chatgpt.com/c/abc12345/extra")).toBe("");
    expect(chatUrlFromPage("https://chatgpt.com.evil.com/c/abc12345")).toBe("");
    expect(chatUrlFromPage("https://gemini.google.com/app/abc12345")).toBe("");
    expect(chatUrlFromPage("")).toBe("");
    expect(chatUrlFromPage(null)).toBe("");
    expect(chatUrlFromPage(undefined)).toBe("");
    expect(chatUrlFromPage(12345)).toBe("");
  });

  it("A3 sameChatPage compares hash-stripped urls, requires non-empty cur", () => {
    const { sameChatPage } = req("../electron/chaturl.cjs");
    expect(sameChatPage("https://chatgpt.com/c/abc12345", "https://chatgpt.com/c/abc12345")).toBe(true);
    expect(sameChatPage("https://chatgpt.com/c/abc12345#x", "https://chatgpt.com/c/abc12345")).toBe(true);
    expect(sameChatPage("https://chatgpt.com/c/abc12345", "https://chatgpt.com/c/zzzz9999")).toBe(false);
    expect(sameChatPage("", "https://chatgpt.com/c/abc12345")).toBe(false);
    expect(sameChatPage(undefined, "https://chatgpt.com/c/abc12345")).toBe(false);
  });
});
