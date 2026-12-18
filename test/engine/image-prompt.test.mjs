import { describe, it, expect, vi, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const providers = require("../../electron/providers.cjs");
const { createLiveAdapters } = require("../../electron/engine/adapters.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

const IMAGE = { mime: "image/png", data: "iVBORw0KGgo=" };
const LOCAL = {
  id: "local",
  name: "qwen",
  url: "http://127.0.0.1:8080/v1",
  protocol: "openai",
  model: "qwen4-35b-a3b",
  apiKey: "",
  local: true,
};

const countRule = (text) => (String(text).match(/Describe only what is visible/gi) ?? []).length;

afterEach(() => vi.restoreAllMocks());

describe("Image prompt: describe only what is visible", () => {
  it("adds the image prompt rule to the user message when an image is attached", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-image-prompt-"));
    try {
      let captured = null;
      await runTurn({
        userText: "Look at this screenshot and explain what is wrong please",
        images: [IMAGE],
        settings: { projects: { current: dir } },
        callModel: vi.fn(async ({ messages }) => {
          captured = messages;
          return { text: "done", toolCalls: [] };
        }),
      });
      const currentUser = captured.filter((m) => m.role === "user").at(-1);
      expect(currentUser.text).toMatch(/describe only what is visible/i);
      expect(currentUser.text).toMatch(/not visible/i);
      expect(currentUser.images).toEqual([IMAGE]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends the rule once in the wire text for an image message", async () => {
    const spy = vi.spyOn(providers, "completeWithFallback").mockResolvedValue({ text: "pong", toolCalls: [] });
    const adapters = createLiveAdapters({ entries: [LOCAL], settings: {} });
    await adapters.callModel({
      messages: [{ role: "user", content: "Look at this image", images: [IMAGE] }],
    });
    const cfg = spy.mock.calls.at(-1)[0];
    const wire = cfg.messages.find((m) => m.role === "user");
    expect(wire.text).toMatch(/describe only what is visible/i);
    expect(wire.text).toMatch(/not visible/i);
    expect(countRule(wire.text)).toBe(1);

    const body = providers.openaiBody({ model: "qwen", messages: cfg.messages, stream: false });
    const content = body.messages.find((m) => m.role === "user").content;
    const textPart = content.find((p) => p.type === "text");
    expect(countRule(textPart.text)).toBe(1);
  });

  it("does not add the rule to a text-only message", async () => {
    const spy = vi.spyOn(providers, "completeWithFallback").mockResolvedValue({ text: "pong", toolCalls: [] });
    const adapters = createLiveAdapters({ entries: [LOCAL], settings: {} });
    await adapters.callModel({ messages: [{ role: "user", content: "hello" }] });
    const cfg = spy.mock.calls.at(-1)[0];
    const wire = cfg.messages.find((m) => m.role === "user");
    expect(wire.text).toBe("hello");
    expect(countRule(wire.text)).toBe(0);
  });
});
