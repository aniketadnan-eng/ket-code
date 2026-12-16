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
      expect(diffEvt.diff.checkpointId).toBe("cp-42");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
