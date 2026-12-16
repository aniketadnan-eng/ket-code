// KetCode PATCH 33 - stale (repeated) answer guard for ChatGPT web asks.
// Tests the exported isStaleAnswer function.
import { describe, expect, it } from "vitest";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const { isStaleAnswer } = require(path.join(appRoot, "electron", "webconsult.cjs"));

// A real-looking previous answer, and a different one of the same length class.
const T = "The Eiffel Tower was completed in 1889 for the World's Fair in Paris. It stands 330 metres tall and was the tallest man-made structure in the world until 1930.";
const T2 = "Photosynthesis is the process by which green plants convert sunlight, water and carbon dioxide into glucose and oxygen, mostly inside the chloroplasts of their leaf cells.";

describe("PATCH 33: isStaleAnswer", () => {
  it("is true for an identical 60+ char answer and baseline", () => {
    expect(T.length).toBeGreaterThanOrEqual(60);
    expect(isStaleAnswer(T, T, undefined)).toBe(true);
  });

  it("is true for the same words with markdown bold and different whitespace", () => {
    const fancy = "**The Eiffel Tower**   was completed in 1889 for the\n\nWorld's Fair in *Paris*.\n\nIt stands 330 metres tall and was the tallest man-made structure in the world until 1930.";
    expect(isStaleAnswer(fancy, T, undefined)).toBe(true);
  });

  it("is true for a 415-char answer whose first 400 chars equal the baseline (cut to 400)", () => {
    const filler = "Here is the picture you asked for, a red bicycle leaning against a brick wall in warm afternoon light with long soft shadows across the cobblestones of a quiet side street, two cats asleep on a windowsill above it, laundry lines strung between the balconies, a baker arranging loaves in the shop window next door, and an old man reading a newspaper on the bench under the plane tree at the corner of the square. ";
    expect(filler.length).toBeGreaterThanOrEqual(400);
    const answer = filler + "The image is ready above and you can download it or ask for another version.";
    const padded = answer.length < 415 ? answer + " ".repeat(415 - answer.length) : answer.slice(0, 415);
    expect(padded.length).toBe(415);
    expect(isStaleAnswer(padded, padded.slice(0, 400), undefined)).toBe(true);
  });

  it("is false for a clearly different 60+ char answer with a 60+ char baseline", () => {
    expect(T2.length).toBeGreaterThanOrEqual(60);
    expect(isStaleAnswer(T2, T, undefined)).toBe(false);
  });

  it("is false for identical short answers that may legitimately repeat", () => {
    expect(isStaleAnswer("4", "4", undefined)).toBe(false);
    const pair39 = "x".repeat(39);
    expect(isStaleAnswer(pair39, pair39, undefined)).toBe(false);
  });

  it("uses lastReturned when the baseline is missing", () => {
    expect(isStaleAnswer(T, undefined, T)).toBe(true);
    expect(isStaleAnswer(T2, undefined, T)).toBe(false);
  });

  it("is false for non-string inputs", () => {
    expect(isStaleAnswer(undefined, T, T)).toBe(false);
    expect(isStaleAnswer(null, null, null)).toBe(false);
    expect(isStaleAnswer(123, 123, 123)).toBe(false);
    expect(isStaleAnswer("", "", "")).toBe(false);
    expect(isStaleAnswer(T, 123, 123)).toBe(false);
  });

  it("is exported as a function", () => {
    expect(typeof isStaleAnswer).toBe("function");
  });
});
