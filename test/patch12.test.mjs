// KetCode V5.14.21 PATCH 12 - new ChatGPT response selectors.
// These tests check the selector list only, NOT the real ChatGPT page.
import { describe, expect, it } from "vitest";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const req = (m) => require(path.join(appRoot, "electron", m));
const { DEFAULT_RECIPES } = req("webconsult.cjs");
const chatgptBlock = DEFAULT_RECIPES.find((s) => s.id === "chatgpt");
const geminiBlock = DEFAULT_RECIPES.find((s) => s.id === "gemini");

const chatgptResps = chatgptBlock.responses;
const geminiResps = geminiBlock.responses;

describe("PATCH 12: ChatGPT response selectors updated", () => {
  it("(1) chatgpt.responses[0] and [1] are the new selectors, in order:", () => {
    expect(chatgptResps[0]).toBe('[data-markdown-text-style="assistant-message"]');
    expect(chatgptResps[1]).toBe("[data-response-body]");
  });

  it("(2) chatgpt.responses contains NONE of the excluded markers:", () => {
    const bad = ["data-markdown-copy", "data-chatgpt-assistant-response", "data-final-response"];
    const json = JSON.stringify(chatgptResps);
    for (const b of bad) {
      expect(json).not.toContain(b);
    }
  });

  it("(3) the four old selectors are still present after the two new ones, in original order:", () => {
    // The four old selectors must stay after the new ones, in their original order.
    const expectedOld = ["[data-message-author-role=\"assistant\"] .markdown", "[data-message-author-role=\"assistant\"]", "article .markdown", ".markdown"];
    const positions = expectedOld.map((sel) => chatgptResps.indexOf(sel));
    expect(positions.every((i) => i >= 2)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // And the two new ones come FIRST
    expect(chatgptResps.slice(0, 2)).toEqual(['[data-markdown-text-style="assistant-message"]', "[data-response-body]"]);
    expect(chatgptResps.length).toBeGreaterThanOrEqual(6);
  });

  it("(4) gemini.responses is identical to before (compare against literal copy of the live list):", () => {
    const liveGemini = ["model-response .markdown", "model-response", "message-content", ".response-container-content", ".response-container .markdown"];
    expect(geminiResps).toEqual(liveGemini);
  });
});