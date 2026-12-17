import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createLiveAdapters } = require("../../electron/engine/adapters.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

function closedLocalSettings(projectDir) {
  return {
    projects: { current: projectDir },
    local: { url: "http://127.0.0.1:1/v1/chat/completions", model: "qwen" },
  };
}

function sseResponse(text) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`));
      controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`));
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

let origFetch;
let fetchCalls;
beforeEach(() => {
  origFetch = globalThis.fetch;
  fetchCalls = [];
});
afterEach(() => {
  globalThis.fetch = origFetch;
});

describe("hi must reach the request body even on the local/tool route", () => {
  it("sends 'hi' in the HTTP body for a follow-up turn that routes to the local role", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-hi-"));
    globalThis.fetch = vi.fn(async (url, init) => {
      fetchCalls.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return sseResponse("Hey there.");
    });
    try {
      const entries = [{ id: "e1", name: "primary", url: "http://127.0.0.1:59999/v1", protocol: "openai", model: "m", apiKey: "k" }];
      const settings = closedLocalSettings(tmp);
      const adapters = createLiveAdapters({ entries, settings, sessionId: "s-hi" });
      const history = [
        { role: "user", text: "earlier question" },
        { role: "assistant", text: "earlier answer" },
      ];
      const events = [];
      const res = await runTurn({
        ...adapters,
        userText: "hi",
        history,
        mode: "auto",
        entries,
        settings,
        onEvent: (e) => events.push(e),
      });
      expect(res.ok).toBe(true);
      expect(fetchCalls.length).toBeGreaterThan(0);
      const allBodies = fetchCalls.map((c) => JSON.stringify(c.body.messages));
      expect(allBodies.some((b) => b.includes("hi"))).toBe(true);
      expect(events.some((e) => e.fallbackFrom)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
