// The local/cloud contract in one place: one classifier, honored by routing AND by the
// provider sampling policy, with the local-proxy (OmniRoute) case pinned down.
import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { isLocalModelEntry, isLocalHost, isLocalPortUrl } = require("../../electron/local-model.cjs");
const { isLocalEntry, createLiveAdapters } = require("../../electron/engine/adapters.cjs");
const { isLocalContextHost } = require("../../electron/engine/context.cjs");
const providers = require("../../electron/providers.cjs");

const body = (cfg, sampling = { top_k: 20, min_p: 0.05, chat_template_kwargs: { enable_thinking: false } }) =>
  providers.requestBody({ url: cfg.url, protocol: "openai", model: cfg.model, messages: [{ role: "user", text: "hi" }], sampling, ...(cfg.local === undefined ? {} : { local: cfg.local }) });

describe("single local classifier", () => {
  it.each([
    ["explicit local flag wins", { local: true, url: "https://api.example.com/v1", model: "x" }, true],
    ["explicit cloud flag wins over the local port", { local: false, url: "http://127.0.0.1:8080/v1", model: "qwen4" }, false],
    ["port 8080 is the local engine", { url: "http://127.0.0.1:8080/v1", model: "whatever" }, true],
    ["qwen name on a local host is local", { url: "http://localhost:11434/v1", model: "swift-qwen4-35b" }, true],
    ["local proxy on another port is CLOUD", { url: "http://127.0.0.1:20128/v1", model: "grok-x" }, false],
    ["a qwen-named entry on a REMOTE host is cloud", { url: "https://openrouter.ai/api/v1", model: "qwen2.5-coder" }, false],
    ["legacy entry with no url but a qwen name is local", { name: "Swift Qwen", model: "swift-qwen4" }, true],
    ["no url, no name", { url: "", model: "" }, false],
  ])("%s", (_label, entry, expected) => {
    expect(isLocalModelEntry(entry)).toBe(expected);
  });

  it("routing, context budgeting and adapters never disagree", () => {
    for (const entry of [
      { local: true, url: "http://127.0.0.1:8080/v1", model: "qwen4" },
      { local: false, url: "http://127.0.0.1:8080/v1", model: "qwen4" },
      { url: "http://localhost:20128/v1", model: "cloud-model" },
      { url: "https://api.example.com/v1", model: "gpt-x" },
    ]) {
      expect(isLocalEntry(entry), JSON.stringify(entry)).toBe(isLocalModelEntry(entry));
      expect(isLocalContextHost(entry), JSON.stringify(entry)).toBe(isLocalModelEntry(entry));
    }
  });

  it("isLocalHost / isLocalPortUrl agree with the URL parser", () => {
    expect(isLocalHost("http://[::1]:8080/v1")).toBe(true);
    expect(isLocalHost("127.0.0.1:8080/v1")).toBe(true); // scheme-less still counts
    expect(isLocalHost("http://172.15.0.1/v1")).toBe(false);
    expect(isLocalPortUrl("http://192.168.0.9:8080/v1")).toBe(true);
    expect(isLocalPortUrl("http://192.168.0.9:8081/v1")).toBe(false);
    expect(providers.isLocalEndpoint("http://192.168.1.5:11434/v1")).toBe(true);
  });
});

describe("provider sampling honors the same verdict", () => {
  it("recognises the OmniRoute proxy even without a scheme", () => {
    expect(providers.isOmniRouteEndpoint("http://127.0.0.1:20128/v1")).toBe(true);
    expect(providers.isOmniRouteEndpoint("127.0.0.1:20128/v1")).toBe(true);
    expect(providers.isOmniRouteEndpoint("http://localhost:20128/v1/chat/completions")).toBe(true);
    expect(providers.isOmniRouteEndpoint("http://127.0.0.1:8080/v1")).toBe(false);
    expect(providers.isOmniRouteEndpoint("")).toBe(false);
  });

  it("an entry marked cloud on :8080 gets NO llama.cpp-only keys", () => {
    const b = body({ url: "http://127.0.0.1:8080/v1", model: "some-llm", local: false });
    expect("top_k" in b).toBe(false);
    expect("min_p" in b).toBe(false);
    expect("chat_template_kwargs" in b).toBe(false);
  });

  it("a local entry on a non-8080 port keeps the Qwen4 dials", () => {
    const b = body({ url: "http://localhost:11434/v1", model: "swift-qwen4-35b", local: true });
    expect(b.top_k).toBe(20);
    expect(b.chat_template_kwargs).toBeTruthy();
  });

  it("OmniRoute never becomes a PolyStrata target", () => {
    expect(providers.isPolyStrataTarget({ url: "http://127.0.0.1:20128/v1", model: "qwen4-coder" })).toBe(false);
    expect(providers.isPolyStrataTarget({ url: "http://127.0.0.1:8080/v1", model: "qwen4" })).toBe(true);
  });
});

describe("adapters pass the entry through to the provider", () => {
  it("forwards local + saved accounts so 429 rotation can fire", async () => {
    const spy = vi.spyOn(providers, "completeWithFallback").mockResolvedValue({ text: "ok", toolCalls: [] });
    const entry = {
      id: "one", name: "One", url: "https://api.example.com/v1", protocol: "openai", model: "m1",
      apiKey: "k1", local: false,
      accounts: [{ id: "primary", apiKey: "k1" }, { id: "a2", apiKey: "k2" }],
      accountId: "primary",
    };
    const adapters = createLiveAdapters({ entries: [entry], settings: {} });
    await adapters.callModel({ messages: [{ role: "user", text: "hi" }] });
    expect(spy).toHaveBeenCalledTimes(1);
    const cfg = spy.mock.calls[0][0];
    expect(cfg.local).toBe(false);
    expect(cfg.accounts).toHaveLength(2);
    expect(cfg.accountId).toBe("primary");
    spy.mockRestore();
  });

  it("a local entry is forwarded as local:true", async () => {
    const spy = vi.spyOn(providers, "completeWithFallback").mockResolvedValue({ text: "ok", toolCalls: [] });
    const entry = { id: "l", name: "Qwen", url: "http://127.0.0.1:8080/v1", protocol: "openai", model: "qwen4" };
    const adapters = createLiveAdapters({ entries: [entry], settings: {} });
    await adapters.callModel({ messages: [{ role: "user", text: "hi" }] });
    expect(spy.mock.calls[0][0].local).toBe(true);
    spy.mockRestore();
  });
});
