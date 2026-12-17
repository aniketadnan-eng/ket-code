import { describe, it, expect, vi, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const providers = require("../../electron/providers.cjs");
const { createLiveAdapters, isLocalHost } = require("../../electron/engine/adapters.cjs");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Fix 4: accurate tier labels", () => {
  it("detects all local host forms and rejects remote hosts", () => {
    const local = [
      "http://localhost:8080/v1",
      "http://127.0.0.1:8080/v1",
      "http://127.255.255.254/v1",
      "http://[::1]:8080/v1",
      "http://0.0.0.0:8080/v1",
      "http://10.1.2.3:8080/v1",
      "http://172.16.0.1/v1",
      "http://172.31.255.255/v1",
      "http://192.168.1.25:8080/v1",
      "http://169.254.10.10/v1",
      "http://my-machine.local:11434/v1",
    ];
    for (const url of local) {
      expect(isLocalHost(url), url).toBe(true);
    }
    const remote = [
      "https://api.example.com/v1",
      "https://openrouter.ai/api/v1",
      "http://8.8.8.8/v1",
      "http://172.15.0.1/v1",
      "http://172.32.0.1/v1",
      "not a url",
      "",
    ];
    for (const url of remote) {
      expect(isLocalHost(url), url).toBe(false);
    }
  });

  it("emits tier 'local' from the local entry that answered after a 429 rotation", async () => {
    const spy = vi.spyOn(providers, "completeWithFallback");
    const rateErr = new Error("429 Too Many Requests");
    rateErr.status = 429;
    spy.mockRejectedValueOnce(rateErr);
    spy.mockResolvedValueOnce({ text: "local answer", toolCalls: [] });

    const events = [];
    const adapters = createLiveAdapters({
      entries: [
        { id: "one", url: "https://api.example.com/v1", protocol: "openai", model: "cloud-1", apiKey: "k" },
        { id: "two", url: "http://127.0.0.1:8080/v1", protocol: "openai", model: "qwen4-35b-a3b", apiKey: "", local: true },
      ],
      settings: {},
    });
    const res = await adapters.callModel({
      messages: [{ role: "user", content: "hi" }],
      onEvent: (e) => events.push(e),
    });
    expect(res.text).toBe("local answer");
    expect(events).toContainEqual({ tier: "local", model: "qwen4-35b-a3b" });
    expect(events.some((e) => e.tier === "cloud")).toBe(false);
  });

  it("emits tier 'cloud' for remote providers and honors explicit local overrides", async () => {
    vi.spyOn(providers, "completeWithFallback").mockResolvedValue({ text: "remote", toolCalls: [] });

    const cloudEvents = [];
    const cloud = createLiveAdapters({
      entries: [{ id: "c", url: "https://api.example.com/v1", protocol: "openai", model: "cloud-1", apiKey: "k" }],
      settings: {},
    });
    await cloud.callModel({ messages: [{ role: "user", content: "hi" }], onEvent: (e) => cloudEvents.push(e) });
    expect(cloudEvents).toContainEqual({ tier: "cloud", model: "cloud-1" });

    const overrideEvents = [];
    const override = createLiveAdapters({
      entries: [{ id: "l", url: "https://my-proxy.example.com/v1", protocol: "openai", model: "my-local", local: true }],
      settings: {},
    });
    await override.callModel({ messages: [{ role: "user", content: "hi" }], onEvent: (e) => overrideEvents.push(e) });
    expect(overrideEvents).toContainEqual({ tier: "local", model: "my-local" });

    const forceCloudEvents = [];
    const forceCloud = createLiveAdapters({
      entries: [{ id: "x", url: "http://127.0.0.1:8080/v1", protocol: "openai", model: "forced-cloud", local: false }],
      settings: {},
    });
    await forceCloud.callModel({ messages: [{ role: "user", content: "hi" }], onEvent: (e) => forceCloudEvents.push(e) });
    expect(forceCloudEvents).toContainEqual({ tier: "cloud", model: "forced-cloud" });
  });

  it("uses tier 'frontier' when web_consult asks a frontier model", async () => {
    const { consultFrontier } = require("../../electron/engine/frontier.cjs");
    const events = [];
    const res = await consultFrontier({
      args: { service: "gemini", question: "Fix the bug in app.js" },
      projectDir: process.cwd(),
      askWeb: async () => ({ ok: true, service: "gemini", answer: "Use const x = 1;" }),
      onEvent: (e) => events.push(e),
    });
    expect(res.ok).toBe(true);
    expect(events.some((e) => e.tier === "frontier" && e.model === "gemini")).toBe(true);
  });
});

describe("Legacy saved entries (no explicit local field)", () => {
  it("qwen (port 8080) is local; FreeLLMAPI (localhost proxy) is cloud", () => {
    const { tierForEntry } = require("../../electron/engine/adapters.cjs");
    const qwen = { name: "qwen", url: "http://127.0.0.1:8080//v1", model: "swift-qwen4-35b-a3b-gsq-rco-iq3_xxs", local: null };
    const free = { name: "FreeLLMAPI", url: "http://127.0.0.1:31415/v1/chat/completions", model: "auto:faster", local: undefined };
    expect(tierForEntry(qwen)).toBe("local");
    expect(tierForEntry(free)).toBe("cloud");
  });
});
