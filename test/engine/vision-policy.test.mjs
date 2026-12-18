import { describe, it, expect, vi, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const providers = require("../../electron/providers.cjs");
const { createLiveAdapters, supportsVision } = require("../../electron/engine/adapters.cjs");
const { SessionStore } = require("../../electron/sessions.cjs");
const { Keystore, memorySafe } = require("../../electron/keystore.cjs");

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
const CLOUD = {
  id: "cloud",
  name: "My model",
  url: "http://127.0.0.1:31415/v1/chat/completions",
  protocol: "openai",
  model: "auto:faster",
  apiKey: "key",
  local: false,
};

const withSpy = () => vi.spyOn(providers, "completeWithFallback").mockResolvedValue({ text: "pong", toolCalls: [] });
const imageMessages = () => [{ role: "user", content: "Look at this screenshot", images: [IMAGE] }];

afterEach(() => vi.restoreAllMocks());

describe("Vision policy: images go only to models allowed to see them", () => {
  it("local models are vision-capable by default", () => {
    expect(supportsVision(LOCAL)).toBe(true);
    expect(supportsVision({ ...LOCAL, supportsVision: false })).toBe(false);
  });

  it("cloud models are never vision-capable by default", () => {
    expect(supportsVision(CLOUD, { allowCloudImages: false })).toBe(false);
    expect(supportsVision({ ...CLOUD, supportsVision: true }, { allowCloudImages: false })).toBe(false);
    expect(supportsVision({ ...CLOUD, supportsVision: true }, { allowCloudImages: true })).toBe(true);
    expect(supportsVision(CLOUD, { allowCloudImages: true })).toBe(false);
  });

  it("does not send an image to a cloud model for the chat unless the user allows it", async () => {
    const spy = withSpy();
    const adapters = createLiveAdapters({ entries: [{ ...CLOUD, supportsVision: true }], settings: {} });
    const res = await adapters.callModel({ messages: imageMessages() });
    expect(spy).not.toHaveBeenCalled();
    expect(res.error).toBe(true);
    expect(res.text).toMatch(/no vision-capable model/i);
  });

  it("sends an image to a cloud model that is marked vision-capable when the chat allows it", async () => {
    const spy = withSpy();
    const adapters = createLiveAdapters({
      entries: [{ ...CLOUD, supportsVision: true }],
      settings: {},
      allowCloudImages: true,
    });
    const res = await adapters.callModel({ messages: imageMessages() });
    expect(res.error).not.toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const cfg = spy.mock.calls.at(-1)[0];
    const wire = cfg.messages.find((m) => m.role === "user");
    expect(wire.images).toEqual([IMAGE]);
    expect(cfg.model).toBe(CLOUD.model);
  });

  it("does not send an image to an unmarked cloud model even when the chat allows cloud images", async () => {
    const spy = withSpy();
    const adapters = createLiveAdapters({ entries: [{ ...CLOUD }], settings: {}, allowCloudImages: true });
    const res = await adapters.callModel({ messages: imageMessages() });
    expect(spy).not.toHaveBeenCalled();
    expect(res.error).toBe(true);
    expect(res.text).toMatch(/no vision-capable model/i);
  });

  it("says so and never drops the image when the only local model is not vision-capable", async () => {
    const spy = withSpy();
    const adapters = createLiveAdapters({ entries: [{ ...LOCAL, supportsVision: false }], settings: {} });
    const res = await adapters.callModel({ messages: imageMessages() });
    expect(spy).not.toHaveBeenCalled();
    expect(res.error).toBe(true);
    expect(res.text).toMatch(/no vision-capable model/i);
  });

  it("falls back to a capable local model in the pool instead of a cloud model", async () => {
    const spy = withSpy();
    const adapters = createLiveAdapters({ entries: [{ ...CLOUD, supportsVision: true }, { ...LOCAL }], settings: {} });
    const res = await adapters.callModel({ messages: imageMessages() });
    expect(res.error).not.toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const cfg = spy.mock.calls.at(-1)[0];
    expect(cfg.model).toBe(LOCAL.model);
    expect(cfg.messages.find((m) => m.role === "user").images).toEqual([IMAGE]);
  });

  it("stores the per-chat cloud-image allowance on the session", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-vision-session-"));
    try {
      const store = new SessionStore(dir);
      const s = store.create({ mode: 0, title: "chat" });
      store.save({ id: s.id, title: "chat", mode: 0, msgs: [], allowCloudImages: true });
      expect(store.get(s.id).allowCloudImages).toBe(true);
      store.save({ id: s.id, title: "chat", mode: 0, msgs: [], allowCloudImages: false });
      expect(store.get(s.id).allowCloudImages).not.toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stores the vision-capable mark on the model entry", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-vision-model-"));
    try {
      const ks = new Keystore(dir, { safe: memorySafe() });
      const saved = ks.save({ name: "cloud", url: "https://api.example.com/v1", model: "gpt-x", supportsVision: true });
      const again = new Keystore(dir, { safe: memorySafe() });
      expect(saved.supportsVision).toBe(true);
      expect(again.get(saved.id).supportsVision).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
