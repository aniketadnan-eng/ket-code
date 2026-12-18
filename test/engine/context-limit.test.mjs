import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { probeContextTokens } = require("../../electron/engine/adapters.cjs");
const {
  compactMessagesForBudget,
  compactBudgetTokens,
  budgetCharsForContext,
  estimateContextTokens,
} = require("../../electron/engine/context.cjs");
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function bigHistory(n = 20, size = 2000) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push({ role: "user", text: `old question ${i} ${"x".repeat(size)}` });
    out.push({ role: "assistant", text: `old answer ${i} ${"y".repeat(size)}` });
  }
  return out;
}

describe("real local context limit", () => {
  it("reads the context window from the local server /v1/models (not 131072)", async () => {
    const orig = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => {
      expect(String(url)).toContain("/v1/models");
      return jsonResponse({
        object: "list",
        data: [{ id: "swift-qwen4", max_model_len: 65536, context_length: 65536, meta: { n_ctx: 65536 } }],
      });
    });
    globalThis.fetch = fetchMock;
    try {
      const n = await probeContextTokens({ url: "http://127.0.0.1:8080/v1", model: "swift-qwen4", local: true });
      expect(n).toBe(65536);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("falls back to /props n_ctx when /models is absent", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).includes("/props")) {
        return jsonResponse({ default_generation_settings: { n_ctx: 32768 }, model_alias: "swift-qwen4" });
      }
      return jsonResponse({ error: "not found" }, 404);
    });
    try {
      const n = await probeContextTokens({ url: "http://127.0.0.1:8080/v1/chat/completions", model: "swift-qwen4", local: true });
      expect(n).toBe(32768);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("does not probe cloud entries and falls back cleanly when the local server is down", async () => {
    const orig = globalThis.fetch;
    const fetchMock = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED");
    });
    globalThis.fetch = fetchMock;
    try {
      expect(await probeContextTokens({ url: "https://api.example.com/v1", model: "gpt", local: false })).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(0);
      expect(await probeContextTokens({ url: "http://127.0.0.1:8080/v1", model: "qwen", local: true })).toBeNull();
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe("compaction leaves room for the reply", () => {
  it("reserves reply tokens from the context budget when maxTokens is given", () => {
    expect(budgetCharsForContext(65536, 8192)).toBeLessThan(65536 * 4);
    expect(budgetCharsForContext(65536, 8192)).toBeLessThan((65536 - 8192) * 4);
    expect(compactBudgetTokens(65536, 8192)).toBeLessThan(65536 - 8192);
    expect(compactBudgetTokens(65536, 8192)).toBeGreaterThan(0);
  });

  it("compacts a too-large history before the call and keeps the newest user message", () => {
    const msgs = [
      ...bigHistory(10, 1200).map((m) => ({ role: m.role, content: m.text, text: m.text })),
      { role: "user", content: "current question", text: "current question" },
    ];
    const out = compactMessagesForBudget(msgs, { contextTokens: 4000, maxTokens: 800 });
    const budget = compactBudgetTokens(4000, 800);
    expect(estimateContextTokens(out)).toBeLessThanOrEqual(budget);
    expect(out.at(-1).content).toBe("current question");
    expect(out.length).toBeLessThan(msgs.length);
  });

  it("core-loop sends compacted messages that fit the real limit with reply room", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-ctx-pre-"));
    let seen = null;
    const callModel = vi.fn(async ({ messages }) => {
      seen = messages;
      return { text: "ok", toolCalls: [] };
    });
    try {
      const res = await runCoreLoop({
        userText: "new question",
        history: bigHistory(12, 1500),
        projectDir: tmp,
        callModel,
        contextTokens: 8000,
        maxTokens: 800,
      });
      expect(res.ok).toBe(true);
      expect(seen).toBeTruthy();
      const chars = seen.reduce((n, m) => n + String(m.content ?? m.text ?? "").length, 0);
      expect(chars).toBeLessThanOrEqual(compactBudgetTokens(4000, 800) * 4);
      expect(seen.some((m) => String(m.content ?? "").includes("new question"))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("context-window error: compact and retry once", () => {
  it("retries once after a thrown context-window error with compacted messages", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-ctx-retry-"));
    let calls = 0;
    const seen = [];
    const callModel = vi.fn(async ({ messages }) => {
      calls += 1;
      seen.push(messages);
      if (calls === 1) throw new Error("400 request exceeds the context window: 64618 tokens > 65536");
      return { text: "Recovered answer", toolCalls: [] };
    });
    try {
      const res = await runCoreLoop({
        userText: "hi",
        history: bigHistory(8, 1000),
        projectDir: tmp,
        callModel,
        contextTokens: 65536,
        maxTokens: 8192,
      });
      expect(res.ok).toBe(true);
      expect(res.text).toBe("Recovered answer");
      expect(calls).toBe(2);
      expect(JSON.stringify(seen[1]).length).toBeLessThan(JSON.stringify(seen[0]).length);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("retries once when the provider returns the context error as an error reply", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-ctx-retry2-"));
    let calls = 0;
    const callModel = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { text: "Error: 400 request exceeds the context window", error: true, toolCalls: [] };
      return { text: "Second try worked", toolCalls: [] };
    });
    try {
      const res = await runCoreLoop({
        userText: "hi",
        history: bigHistory(4, 500),
        projectDir: tmp,
        callModel,
        contextTokens: 65536,
        maxTokens: 8192,
      });
      expect(res.ok).toBe(true);
      expect(res.text).toBe("Second try worked");
      expect(calls).toBe(2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("stops after one retry when the error repeats", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-ctx-retry3-"));
    let calls = 0;
    const callModel = vi.fn(async () => {
      calls += 1;
      return { text: "Error: 400 request exceeds the context window", error: true, toolCalls: [] };
    });
    try {
      const res = await runCoreLoop({
        userText: "hi",
        history: bigHistory(2, 300),
        projectDir: tmp,
        callModel,
        contextTokens: 65536,
        maxTokens: 8192,
      });
      expect(calls).toBe(2);
      expect(res.ok).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
