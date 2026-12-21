import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildSystemPrompt, promptPrefixHash, PREFIX_HASH_CHARS } = require("../../electron/engine/prompt.cjs");
const { requestBody } = require("../../electron/providers.cjs");

describe("prompt cache prefix stability & cache_prompt", () => {
  it("keeps the static prefix byte-identical across varying dynamic inputs", () => {
    const p1 = buildSystemPrompt({
      mode: "auto",
      projectDir: "/tmp/proj-a",
      skillsCatalog: "skillA: does A",
      profileBlock: "User prefers dark mode",
      backend: "local",
      model: "qwen-a",
    });
    const p2 = buildSystemPrompt({
      mode: "auto",
      projectDir: "/tmp/proj-b",
      skillsCatalog: "skillA: does A",
      profileBlock: "User prefers light mode",
      backend: "cloud",
      model: "qwen-b",
    });
    expect(p1.slice(0, PREFIX_HASH_CHARS)).toBe(p2.slice(0, PREFIX_HASH_CHARS));
    expect(promptPrefixHash(p1)).toBe(promptPrefixHash(p2));
  });

  it("sets cache_prompt on local OpenAI-compatible endpoints and strips it for cloud/OmniRoute", () => {
    const localBody = requestBody({
      protocol: "openai",
      url: "http://127.0.0.1:8080/v1/chat/completions",
      model: "qwen3.5-35b-a3b",
      messages: [{ role: "user", text: "hi" }],
    });
    expect(localBody.cache_prompt).toBe(true);

    const omniBody = requestBody({
      protocol: "openai",
      url: "http://127.0.0.1:20128/v1/chat/completions",
      model: "qwen3.8-27b",
      messages: [{ role: "user", text: "hi" }],
    });
    expect(omniBody.cache_prompt).toBeUndefined();

    const cloudBody = requestBody({
      protocol: "openai",
      url: "https://api.example.com/v1/chat/completions",
      model: "cloud-model",
      sampling: { cache_prompt: true, top_k: 40 },
      messages: [{ role: "user", text: "hi" }],
    });
    expect(cloudBody.cache_prompt).toBeUndefined();
    expect(cloudBody.top_k).toBeUndefined();
  });
});
