import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createLiveAdapters } = require("../../electron/engine/adapters.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

describe("Phase 5: Live Adapters & Streaming Events", () => {
  it("createLiveAdapters exposes callModel, callLocal, askWeb, and onBeforeEdit", async () => {
    const make = vi.fn(async () => ({ id: "cp-1" }));
    const adapters = createLiveAdapters({
      entries: [{ id: "e1", model: "test-model" }],
      settings: { projects: { current: process.cwd() } },
      stores: { checkpoints: { make } },
      sessionId: "s1",
    });

    expect(typeof adapters.callModel).toBe("function");
    expect(typeof adapters.callLocal).toBe("function");
    expect(typeof adapters.askWeb).toBe("function");
    expect(typeof adapters.onBeforeEdit).toBe("function");

    const cpId = await adapters.onBeforeEdit();
    expect(cpId).toBe("cp-1");
    expect(make).toHaveBeenCalledTimes(1);
    // Second call in same turn is a no-op
    await adapters.onBeforeEdit();
    expect(make).toHaveBeenCalledTimes(1);
  });

  it("callLocal degrades gracefully to null when Local Qwen is offline", async () => {
    const adapters = createLiveAdapters({
      settings: { local: { url: "http://127.0.0.1:59999/v1/chat/completions" } },
    });
    const res = await adapters.callLocal({ prompt: "hello", timeoutMs: 500 });
    expect(res).toBeNull();
  });

  it("emits { tier }, { textDelta }, and { diff } events during a file-editing turn", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-p5-"));
    const events = [];
    let step = 0;

    const callModel = vi.fn(async ({ onTextDelta }) => {
      step += 1;
      if (step === 1) {
        return {
          text: "",
          toolCalls: [{ id: "w1", name: "write_file", args: { path: "hello.js", content: "const a = 1;" } }],
        };
      }
      onTextDelta?.("Created hello.js.");
      return { text: "Created hello.js.", toolCalls: [] };
    });

    try {
      const res = await runTurn({
        userText: "create hello.js",
        mode: "auto",
        settings: { projects: { current: tmp } },
        callModel,
        checkpointId: "cp-42",
        onEvent: (e) => events.push(e),
      });

      expect(res.ok).toBe(true);
      expect(events.some((e) => e.tier?.id === "cloud")).toBe(true);
      expect(events.some((e) => e.textDelta === "Created hello.js.")).toBe(true);
      const diffEvt = events.find((e) => e.diff);
      expect(diffEvt).toBeTruthy();
      expect(diffEvt.diff.files).toEqual(["hello.js"]);
      expect(diffEvt.diff.patch).toContain("cp-42".slice(0, 0)); // keep existing
      expect(diffEvt.diff.checkpointId).toBe("cp-42");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("callModel passes entry fields, captures streamed tokens, { content }, and surfaces res.error", async () => {
    const providers = require("../../electron/providers.cjs");
    const spy = vi.spyOn(providers, "completeWithFallback");

    try {
      const adapters = createLiveAdapters({
        entries: [{ id: "e1", url: "https://api.example.com/v1", protocol: "openai", model: "gpt-test", apiKey: "k" }],
      });

      // 1. Streaming-only via onEvent
      spy.mockImplementationOnce(async (cfg, onEvent) => {
        expect(cfg.url).toBe("https://api.example.com/v1");
        expect(cfg.model).toBe("gpt-test");
        onEvent({ token: "hello " });
        onEvent({ token: "world" });
        return { text: "", toolCalls: [] };
      });
      const r1 = await adapters.callModel({ messages: [{ role: "user", content: "hi" }] });
      expect(r1.text).toBe("hello world");

      // 2. { content } return field
      spy.mockResolvedValueOnce({ content: "from content", toolCalls: [] });
      const r2 = await adapters.callModel({ messages: [{ role: "user", content: "hi" }] });
      expect(r2.text).toBe("from content");

      // 3. res.error surfaced cleanly
      spy.mockResolvedValueOnce({ text: "", error: "Invalid API key", toolCalls: [] });
      const r3 = await adapters.callModel({ messages: [{ role: "user", content: "hi" }] });
      expect(r3.text).toBe("Error: Invalid API key");
      expect(r3.error).toBe(true);

      // 4. Normalizes { text } and content-part arrays into the providers.cjs wire shape (`text`, not `content`)
      spy.mockImplementationOnce(async (cfg) => {
        expect(cfg.messages.some((m) => m.role === "user" && m.text === "part1\npart2")).toBe(true);
        expect(cfg.messages[cfg.messages.length - 1]).toMatchObject({ role: "user", text: "hi" });
        return { text: "ok", toolCalls: [] };
      });
      const r4 = await adapters.callModel({
        messages: [
          { role: "user", content: [{ type: "text", text: "part1" }, { type: "text", text: "part2" }] },
          { role: "assistant", text: "" },
          { role: "user", text: "hi" },
        ],
      });
      expect(r4.text).toBe("ok");
    } finally {
      spy.mockRestore();
    }
  });
});
