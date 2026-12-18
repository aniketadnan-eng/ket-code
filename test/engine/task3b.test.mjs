import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const providers = require("../../electron/providers.cjs");
const { createLiveAdapters, DEFAULT_MAX_TOKENS } = require("../../electron/engine/adapters.cjs");
const {
  runCoreLoop,
  DEFAULT_MAX_TOKENS: LOOP_DEFAULT_MAX_TOKENS,
} = require("../../electron/engine/core-loop.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");
const {
  compactOlderMessages,
  contextTokensFor,
  budgetCharsForContext,
  DEFAULT_LOCAL_CONTEXT_TOKENS,
  DEFAULT_CLOUD_CONTEXT_TOKENS,
  CHARS_PER_TOKEN,
  BUDGET_RATIO,
} = require("../../electron/engine/context.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");
const { runDoctor } = require("../../scripts/doctor.cjs");

const LOCAL_ENTRY = {
  id: "local",
  name: "qwen",
  url: "http://127.0.0.1:8080/v1",
  protocol: "openai",
  model: "qwen4-35b-a3b",
  apiKey: "",
  local: true,
};
const CLOUD_ENTRY = {
  id: "cloud",
  name: "My model",
  url: "http://127.0.0.1:31415/v1/chat/completions",
  protocol: "openai",
  model: "auto:faster",
  apiKey: "super-secret-key-123",
};
const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ket-${name}-`));
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

function goodCallModel() {
  return vi.fn(async ({ messages, tools }) => {
    const last = messages[messages.length - 1];
    if (Array.isArray(tools) && tools.length) {
      return { text: "", toolCalls: [{ id: "call-1", name: "echo", args: { text: "ping" } }] };
    }
    if (last?.role === "tool") return { text: "ping", toolCalls: [] };
    return { text: "pong", toolCalls: [] };
  });
}

describe("Task 3b.1: max_tokens and finish_reason length", () => {
  it("main loop sends default max_tokens 8192 and lets callers configure it", async () => {
    expect(DEFAULT_MAX_TOKENS).toBe(8192);
    expect(LOOP_DEFAULT_MAX_TOKENS).toBe(8192);

    const spy = vi.spyOn(providers, "completeWithFallback").mockResolvedValue({ text: "ok", toolCalls: [] });
    try {
      const adapters = createLiveAdapters({ entries: [LOCAL_ENTRY, CLOUD_ENTRY], settings: {} });
      await adapters.callModel({ messages: [{ role: "user", content: "hi" }] });
      expect(spy.mock.calls[0][0].maxTokens).toBe(8192);
      await adapters.callModel({ messages: [{ role: "user", content: "hi" }], maxTokens: 6000 });
      expect(spy.mock.calls[1][0].maxTokens).toBe(6000);
    } finally {
      spy.mockRestore();
    }

    const localBody = providers.requestBody({
      url: LOCAL_ENTRY.url,
      protocol: "openai",
      model: LOCAL_ENTRY.model,
      messages: [{ role: "user", text: "hi" }],
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }],
      maxTokens: 8192,
      stream: true,
    });
    expect(localBody.max_tokens).toBe(8192);
    const cloudBody = providers.requestBody({
      url: "https://api.example.com/v1",
      protocol: "openai",
      model: "gpt-test",
      messages: [{ role: "user", text: "hi" }],
      maxTokens: 8192,
      stream: true,
    });
    expect(cloudBody.max_tokens).toBe(8192);

    const dir = tmpDir("maxtok");
    try {
      const gateway = createToolGateway({ projectDir: dir, mode: "auto" });
      const seen = [];
      const callModel = vi.fn(async (params) => {
        seen.push(params.maxTokens);
        return { text: "done", toolCalls: [] };
      });
      await runCoreLoop({ userText: "say done please", projectDir: dir, gateway, callModel });
      expect(seen[0]).toBe(8192);
      await runCoreLoop({ userText: "say done please", projectDir: dir, gateway, callModel, maxTokens: 6000 });
      expect(seen[1]).toBe(6000);

      const seenTurn = [];
      await runTurn({
        userText: "Read all the files in this folder and report the results please",
        settings: { projects: { current: dir }, pipeline: { maxTokens: 5000 } },
        callModel: vi.fn(async (params) => {
          seenTurn.push(params.maxTokens);
          return { text: "done", toolCalls: [] };
        }),
      });
      expect(seenTurn[0]).toBe(5000);
    } finally {
      rm(dir);
    }
  });

  it("reports finish_reason length visibly and never returns it as a final answer", async () => {
    const oai = providers.parseResponse("openai", {
      choices: [{ message: { content: "partial" }, finish_reason: "length" }],
    });
    expect(oai.stop).toBe("length");
    const gem = providers.parseResponse("gemini", {
      candidates: [{ content: { parts: [{ text: "partial" }] }, finishReason: "MAX_TOKENS" }],
    });
    expect(gem.stop).toBe("length");

    const spy = vi.spyOn(providers, "completeWithFallback").mockResolvedValue({
      text: "partial",
      toolCalls: [],
      stop: "length",
    });
    try {
      const adapters = createLiveAdapters({ entries: [CLOUD_ENTRY], settings: {} });
      const r = await adapters.callModel({ messages: [{ role: "user", content: "hi" }] });
      expect(r.stop).toBe("length");
    } finally {
      spy.mockRestore();
    }

    const dir = tmpDir("length");
    try {
      const gateway = createToolGateway({ projectDir: dir, mode: "auto" });
      const events = [];
      const res = await runCoreLoop({
        userText: "write a very long answer please",
        projectDir: dir,
        gateway,
        callModel: vi.fn(async () => ({ text: "partial answer", toolCalls: [], stop: "length" })),
        onEvent: (e) => events.push(e),
      });
      expect(res.ok).toBe(false);
      expect(res.truncated).toBe(true);
      expect(res.error).toMatch(/finish_reason=length|token limit/i);
      expect(res.text).toContain("partial answer");
      expect(res.text).toMatch(/cut off|token limit|finish_reason=length/i);
      expect(events.some((e) => e.error && /finish_reason=length|token limit/i.test(e.error))).toBe(true);
    } finally {
      rm(dir);
    }
  });
});

describe("Task 3b.2: per-provider context budget", () => {
  it("derives token and char budgets from entry.contextTokens with local/cloud defaults", () => {
    expect(DEFAULT_LOCAL_CONTEXT_TOKENS).toBe(131072);
    expect(DEFAULT_CLOUD_CONTEXT_TOKENS).toBeGreaterThan(0);
    expect(CHARS_PER_TOKEN).toBeGreaterThan(0);
    expect(BUDGET_RATIO).toBeGreaterThan(0);
    expect(BUDGET_RATIO).toBeLessThanOrEqual(1);

    expect(contextTokensFor(LOCAL_ENTRY)).toBe(131072);
    expect(contextTokensFor({ url: "https://api.example.com/v1", model: "gpt" })).toBe(DEFAULT_CLOUD_CONTEXT_TOKENS);
    expect(contextTokensFor({ ...LOCAL_ENTRY, contextTokens: 64000 })).toBe(64000);
    expect(budgetCharsForContext(131072)).toBe(Math.floor(131072 * CHARS_PER_TOKEN * BUDGET_RATIO));
    expect(budgetCharsForContext(131072)).toBeGreaterThan(32000);
  });

  it("keeps older results with a larger local budget, compacts with a smaller cloud budget, and keeps pinned + last-8 rules", () => {
    const makeMsgs = (size, count = 12) =>
      Array.from({ length: count }, (_, i) => ({ role: "assistant", toolCalls: [{ id: `r${i}`, name: "read_file", args: { path: `src/f${i}.js` } }] })).flatMap(
        (assistantMsg, i) => [assistantMsg, { role: "tool", name: "read_file", toolCallId: `r${i}`, content: `${i}:${"x".repeat(size)}` }]
      );

    // 12 x 10k chars = 120k: local budget (~393k chars) keeps all; cloud budget (~98k) compacts the oldest 2.
    const big = makeMsgs(10000);
    const localCompacted = compactOlderMessages(big, { contextTokens: 131072 });
    expect(localCompacted.every((m) => m.role !== "tool" || !String(m.content).includes("[compacted"))).toBe(true);
    const cloudCompacted = compactOlderMessages(big, { contextTokens: DEFAULT_CLOUD_CONTEXT_TOKENS });
    const toolAt = (arr, i) => arr[1 + i * 2];
    expect(toolAt(cloudCompacted, 0).content).toContain("[compacted");
    expect(toolAt(cloudCompacted, 1).content).toContain("[compacted");
    for (let i = 2; i < 12; i += 1) expect(toolAt(cloudCompacted, i).content).toContain("x".repeat(100));
    expect(cloudCompacted[1].content).toContain("src/f0.js");

    // Tiny budget still keeps the newest 8 tool results and the pinned read-then-edited file.
    const pinned = [
      { role: "assistant", toolCalls: [{ id: "r-app", name: "read_file", args: { path: "src\\app.js" } }] },
      { role: "tool", name: "read_file", toolCallId: "r-app", content: `APP:${"x".repeat(1000)}` },
      { role: "assistant", toolCalls: [{ id: "e-app", name: "edit_file", args: { path: "src/app.js" } }] },
      ...makeMsgs(1000, 10),
    ];
    const tiny = compactOlderMessages(pinned, { contextTokens: 1 });
    expect(tiny[1].content).toContain("APP:");
    // Newest 8 tool results (i=2..9) stay verbatim; the oldest two (i=0,1) are compacted.
    for (let i = 2; i < 10; i += 1) expect(tiny[4 + i * 2].content).toContain("x".repeat(100));
    expect(tiny[4].content).toContain("[compacted");
    expect(tiny[6].content).toContain("[compacted");
  });

  it("core loop uses entry.contextTokens when compacting older messages", async () => {
    const dir = tmpDir("ctx-entry");
    try {
      const history = [];
      for (let i = 0; i < 10; i += 1) {
        history.push({ role: "assistant", toolCalls: [{ id: `r${i}`, name: "read_file", args: { path: `f${i}.js` } }] });
        history.push({ role: "tool", name: "read_file", toolCallId: `r${i}`, content: `${i}:${"y".repeat(1000)}` });
      }
      let seenMessages = null;
      await runTurn({
        userText: "Read all the files in this folder and report the results please",
        history,
        entries: [{ ...LOCAL_ENTRY, contextTokens: 500 }],
        settings: { projects: { current: dir } },
        callModel: vi.fn(async ({ messages }) => {
          seenMessages = messages;
          return { text: "done", toolCalls: [] };
        }),
      });
      expect(seenMessages.some((m) => m.role === "tool" && /\[compacted/.test(String(m.content)))).toBe(true);
    } finally {
      rm(dir);
    }
  });
});

describe("Task 3b.3: images and doctor image check", () => {
  it("passes user images through runTurn/adapters as OpenAI content parts", async () => {
    const dir = tmpDir("images");
    const image = { mime: "image/png", data: "iVBORw0KGgo=" };
    try {
      let captured = null;
      await runTurn({
        userText: "Look at this screenshot and explain what is wrong please",
        images: [image],
        settings: { projects: { current: dir } },
        callModel: vi.fn(async ({ messages }) => {
          captured = messages;
          return { text: "done", toolCalls: [] };
        }),
      });
      const currentUser = captured.filter((m) => m.role === "user").at(-1);
      expect(currentUser.images).toEqual([image]);

      const spy = vi.spyOn(providers, "completeWithFallback").mockResolvedValue({ text: "pong", toolCalls: [] });
      try {
        const adapters = createLiveAdapters({ entries: [LOCAL_ENTRY], settings: {} });
        await adapters.callModel({
          messages: [{ role: "user", content: "Look at this image", images: [image] }],
        });
        const cfg = spy.mock.calls.at(-1)[0];
        const wire = cfg.messages.find((m) => m.role === "user");
        expect(wire.images).toEqual([image]);
        const body = providers.openaiBody({
          model: "qwen",
          messages: cfg.messages,
          stream: false,
          maxTokens: 8192,
        });
        const content = body.messages.find((m) => m.role === "user").content;
        expect(content).toEqual([
          { type: "text", text: 'Look at this image\n\nDescribe only what is visible. If something is not visible, say "not visible" instead of guessing.' },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ]);
      } finally {
        spy.mockRestore();
      }
    } finally {
      rm(dir);
    }
  });

  it("doctor sends a tiny PNG to local and reports PASS, SKIP, or FAIL", async () => {
    const makeDoctor = (localCallModel) => {
      const seenImages = [];
      const askWeb = vi.fn(async () => ({ ok: true, service: "gemini", answer: "pong" }));
      const createAdapters = ({ provider }) => {
        if (provider === "local") {
          return {
            callModel: vi.fn(async (params) => {
              const last = params.messages[params.messages.length - 1];
              if (last?.images?.length) {
                seenImages.push(last.images);
                return localCallModel(params);
              }
              return goodCallModel()(params);
            }),
          };
        }
        if (provider === "cloud") return { callModel: goodCallModel() };
        return { askWeb };
      };
      return { createAdapters, seenImages };
    };

    // PASS
    const pass = makeDoctor(async () => ({ text: "pong", toolCalls: [] }));
    const lines = [];
    const res = await runDoctor({
      entries: [LOCAL_ENTRY, CLOUD_ENTRY],
      settings: {},
      createAdapters: pass.createAdapters,
      print: (l) => lines.push(l),
    });
    const image = res.results.find((r) => r.provider === "image");
    expect(image.status).toBe("PASS");
    expect(lines.some((l) => /^PASS image /.test(l))).toBe(true);
    expect(pass.seenImages).toHaveLength(1);
    expect(pass.seenImages[0][0].mime).toBe("image/png");
    expect(pass.seenImages[0][0].data.length).toBeGreaterThan(20);

    // SKIP when the local provider itself failed (no image request is sent).
    const skip = makeDoctor(async () => ({ text: "pong", toolCalls: [] }));
    const skipRes = await runDoctor({
      entries: [LOCAL_ENTRY, CLOUD_ENTRY],
      settings: {},
      createAdapters: ({ provider }) =>
        provider === "local"
          ? { callModel: vi.fn(async () => ({ text: "", toolCalls: [] })) }
          : skip.createAdapters({ provider }),
      print: () => {},
    });
    expect(skipRes.results.find((r) => r.provider === "image").status).toBe("SKIP");
    expect(skipRes.lines.some((l) => /^SKIP image /.test(l))).toBe(true);

    // FAIL when local rejects the image request.
    const fail = makeDoctor(async () => ({ text: "Error: 400 image_url not supported", toolCalls: [], error: true }));
    const failRes = await runDoctor({
      entries: [LOCAL_ENTRY, CLOUD_ENTRY],
      settings: {},
      createAdapters: fail.createAdapters,
      print: () => {},
    });
    const failImage = failRes.results.find((r) => r.provider === "image");
    expect(failImage.status).toBe("FAIL");
    expect(failImage.reason).toMatch(/image_url not supported|400/i);
    expect(failRes.exitCode).toBe(1);
    expect(failRes.lines.some((l) => /^FAIL image /.test(l))).toBe(true);
  });
});
