// Ket Code tool-args reliability regression tests (2026-12-11).
//
// Block 1 - providers.cjs stream/response assembly. Proven pre-fix bugs:
//   * standard OpenAI chunking (id+name in the first chunk, args in later
//     chunks without ids) lost every argument: args came back as {}.
//   * a tool delta at index>0 arriving before index 0 built a sparse
//     toolDeltas array and crashed with
//     "Cannot read properties of undefined (reading 'id')".
// Block 2 - agent.cjs repeat-failure guard. Three identical failing tool
//   calls must stop the turn with a user-visible "Stopped:" message instead
//   of looping until the round budget runs out.
//
// No network: globalThis.fetch is monkey-patched against http://127.0.0.1:9.
import { describe, expect, it, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = path.join(__dirname, "..");
const req = (m) => require(path.join(appRoot, "electron", m));
const providers = req("providers.cjs");
const agent = req("agent.cjs");

// ---------------------------------------------------------------- Block 1

const CFG = {
  model: "synthetic",
  url: "http://127.0.0.1:9",
  protocol: "openai",
  apiKey: "test",
  messages: [{ role: "user", text: "hi" }],
  tools: [],
  maxTokens: 200,
  stream: true,
};
const D = (obj) => `data: ${JSON.stringify(obj)}`;
const origFetch = globalThis.fetch;
afterAll(() => { globalThis.fetch = origFetch; });

async function stream(lines) {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(c) {
        for (const l of lines) c.enqueue(new TextEncoder().encode(l + "\n"));
        c.close();
      },
    }),
  });
  return providers.completeStream(CFG, undefined, {});
}

describe("tool-args reliability: providers.cjs stream assembly", () => {
  it("A: standard OpenAI chunking keeps args split across id-less chunks", async () => {
    const out = await stream([
      D({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_abc", function: { name: "read_file", arguments: "" } }] } }] }),
      D({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{\"path\":" } }] } }] }),
      D({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"C:/x/file.txt\"}" } }] } }] }),
      D({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]",
    ]);
    expect(out.toolCalls.length).toBe(1);
    expect(out.toolCalls[0].name).toBe("read_file");
    expect(out.toolCalls[0].id).toBe("call_abc");
    expect(out.toolCalls[0].args).toEqual({ path: "C:/x/file.txt" });
  });

  it("B: single-chunk full args survive", async () => {
    const out = await stream([
      D({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: "{\"path\":\"C:/x.txt\"}" } }] } }] }),
      D({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]",
    ]);
    expect(out.toolCalls.length).toBe(1);
    expect(out.toolCalls[0].args).toEqual({ path: "C:/x.txt" });
  });

  it("C: two parallel interleaved calls both survive with correct args", async () => {
    const out = await stream([
      D({ choices: [{ delta: { tool_calls: [
        { index: 0, id: "c1", function: { name: "read_file", arguments: "" } },
        { index: 1, id: "c2", function: { name: "list_dir", arguments: "" } },
      ] } }] }),
      D({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{\"path\":\"a\"}" } }] } }] }),
      D({ choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: "{\"path\":\"b\"}" } }] } }] }),
      D({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]",
    ]);
    expect(out.toolCalls.length).toBe(2);
    expect(out.toolCalls.map((tc) => tc.name)).toEqual(["read_file", "list_dir"]);
    expect(out.toolCalls.map((tc) => tc.args)).toEqual([{ path: "a" }, { path: "b" }]);
  });

  it("C2: a delta at index>0 before index 0 does not crash (sparse-hole guard)", async () => {
    const out = await stream([
      D({ choices: [{ delta: { tool_calls: [{ index: 1, id: "c2", function: { name: "list_dir", arguments: "" } }] } }] }),
      D({ choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: "{\"path\":\"b\"}" } }] } }] }),
      D({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: "" } }] } }] }),
      D({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{\"path\":\"a\"}" } }] } }] }),
      D({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]",
    ]);
    expect(out.toolCalls.length).toBe(2);
    const byName = Object.fromEntries(out.toolCalls.map((tc) => [tc.name, tc.args]));
    expect(byName.read_file).toEqual({ path: "a" });
    expect(byName.list_dir).toEqual({ path: "b" });
  });

  it("D: id repeated in every chunk still correlates", async () => {
    const out = await stream([
      D({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c9", function: { name: "read_file", arguments: "" } }] } }] }),
      D({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c9", function: { arguments: "{\"path\":" } }] } }] }),
      D({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c9", function: { arguments: "\"y\"}" } }] } }] }),
      D({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]",
    ]);
    expect(out.toolCalls.length).toBe(1);
    expect(out.toolCalls[0].args).toEqual({ path: "y" });
  });
});

describe("tool-args reliability: providers.cjs non-stream parseResponse", () => {
  it("E: string arguments are parsed", () => {
    const out = providers.parseResponse("openai", {
      choices: [{ message: { tool_calls: [{ id: "x", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } }] } }],
    });
    expect(out.toolCalls.length).toBe(1);
    expect(out.toolCalls[0].name).toBe("read_file");
    expect(out.toolCalls[0].args).toEqual({ path: "a" });
  });

  it("F: object arguments pass through", () => {
    const out = providers.parseResponse("openai", {
      choices: [{ message: { tool_calls: [{ id: "x", function: { name: "read_file", arguments: { path: "a" } } }] } }],
    });
    expect(out.toolCalls[0].args).toEqual({ path: "a" });
  });

  it("G: missing arguments become {}", () => {
    const out = providers.parseResponse("openai", {
      choices: [{ message: { tool_calls: [{ id: "x", function: { name: "read_file" } }] } }],
    });
    expect(out.toolCalls[0].args).toEqual({});
  });
});

// ---------------------------------------------------------------- Block 2

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-tar-"));

describe("tool-args reliability: agent.cjs repeat-failure guard", () => {
  it("stops the turn on the 3rd identical failing tool call with a user-visible message", async () => {
    const settings = { get: () => ({ pipeline: {}, webconsult: { enabled: false } }) };
    const entries = [{ id: "m1", name: "fake", url: "http://127.0.0.1:9", protocol: "openai", apiKey: "", model: "fake" }];
    const ctx = {
      dataDir: tmp(), projectDir: null, settings, webAttachments: [],
      webPool: { askText: async () => { throw new Error("web pool unavailable in tests"); } },
    };
    const origDec = providers.complete;
    const origMain = providers.completeWithFallback;
    let modelCalls = 0;
    providers.complete = async () => ({ text: '{"type":"question","needs":[],"size":"small"}' });
    providers.completeWithFallback = async () => {
      modelCalls += 1;
      if (modelCalls <= 4) return { text: "", toolCalls: [{ id: `c${modelCalls}`, name: "read_file", args: {} }] };
      return { text: "done" };
    };
    let out;
    try {
      out = await agent.runTurn({
        history: [], userText: "read the file", mode: "auto", routeMode: "auto",
        entries, primaryId: "m1", settings, ctx,
      });
    } finally {
      providers.complete = origDec;
      providers.completeWithFallback = origMain;
    }
    expect(modelCalls).toBe(3); // guard fires on the 3rd identical failure; no 4th round
    expect(out.stopped).toBe(true);
    expect(out.toolResults.length).toBe(3);
    expect(out.toolResults.every((r) => r.result && r.result.ok === false)).toBe(true);
    expect(out.text).toContain("Stopped:");
    expect(out.text).toContain("read_file");
    expect(out.text).toContain("path is required");
  }, 30000);

  it("does NOT stop when the failing calls differ in arguments", async () => {
    const settings = { get: () => ({ pipeline: {}, webconsult: { enabled: false } }) };
    const entries = [{ id: "m1", name: "fake", url: "http://127.0.0.1:9", protocol: "openai", apiKey: "", model: "fake" }];
    const ctx = {
      dataDir: tmp(), projectDir: null, settings, webAttachments: [],
      webPool: { askText: async () => { throw new Error("web pool unavailable in tests"); } },
    };
    const origDec = providers.complete;
    const origMain = providers.completeWithFallback;
    const argsSeq = [{}, { path: "zz-nonexistent-a.txt" }, { path: "zz-nonexistent-b.txt" }];
    let modelCalls = 0;
    providers.complete = async () => ({ text: '{"type":"question","needs":[],"size":"small"}' });
    providers.completeWithFallback = async () => {
      const i = modelCalls;
      modelCalls += 1;
      if (i < 3) return { text: "", toolCalls: [{ id: `c${i}`, name: "read_file", args: argsSeq[i] }] };
      return { text: "done" };
    };
    let out;
    try {
      out = await agent.runTurn({
        history: [], userText: "read the files", mode: "auto", routeMode: "auto",
        entries, primaryId: "m1", settings, ctx,
      });
    } finally {
      providers.complete = origDec;
      providers.completeWithFallback = origMain;
    }
    expect(modelCalls).toBe(4); // rounds 0-2 fail with DIFFERENT args; round 3 ends the turn
    expect(out.stopped).toBe(false);
    expect(out.toolResults.length).toBe(3);
    expect(out.text).toBe("done");
  }, 30000);
});