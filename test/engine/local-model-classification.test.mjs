import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { isLocalEntry } = require("../../electron/engine/adapters.cjs");
const { isLocalContextHost } = require("../../electron/engine/context.cjs");

describe("shared local model classification", () => {
  it.each([
    [{ local: true }, true],
    [{ local: false, url: "http://127.0.0.1:8080/v1" }, false],
    [{ url: "http://127.0.0.1:8080/v1", model: "qwen" }, true],
    [{ url: "http://localhost:20128/v1", model: "cloud-model" }, false],
    [{ name: "Swift Qwen", model: "swift-qwen4" }, true],
  ])("keeps routing and context-budget classification in sync: %j", (entry, expected) => {
    expect(isLocalEntry(entry)).toBe(expected);
    expect(isLocalContextHost(entry)).toBe(expected);
  });
});
