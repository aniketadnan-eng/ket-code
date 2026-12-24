import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createLiveAdapters } = require("../../electron/engine/adapters.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");
const { Checkpoints } = require("../../electron/checkpoints.cjs");

/**
 * WIRE-LEVEL E2E: drives the REAL engine/index.cjs -> core-loop.cjs -> adapters.cjs -> providers.cjs
 * chain, intercepting ONLY the HTTP `fetch` boundary. Asserts on the actual serialized JSON body.
 */

function sseResponse(events) {
  const enc = new TextEncoder();
  const text = events
    .map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`)
    .join("");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(text));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function openaiText(text) {
  return sseResponse([
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    "[DONE]",
  ]);
}

function openaiToolCalls(calls) {
  return sseResponse([
    {
      choices: [
        {
          delta: {
            tool_calls: calls.map((c, index) => ({
              index,
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
            })),
          },
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    "[DONE]",
  ]);
}

function anthropicText(text) {
  return sseResponse([
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
  ]);
}

function geminiText(text) {
  return sseResponse([{ candidates: [{ content: { parts: [{ text }] } }] }]);
}

function closedLocalSettings(projectDir) {
  return {
    projects: { current: projectDir },
    // closed port: Local Qwen is offline, callLocal must degrade to null quickly
    local: { url: "http://127.0.0.1:1/v1/chat/completions", model: "qwen" },
  };
}

function bodyOf(init) {
  return JSON.parse(String(init.body));
}

/** The call that went to the entry under test. Local helper calls (intent gate / diff critic)
 *  now travel the SAME provider path as cloud calls, so they are visible at the fetch boundary
 *  too — the assertions below must not accidentally inspect one of those instead. */
function primaryCalls(port = "127.0.0.1:59999") {
  return fetchCalls.filter((c) => c.url.includes(port));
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

function installFetch(handler) {
  globalThis.fetch = vi.fn(async (url, init) => {
    const body = bodyOf(init);
    const call = { url: String(url), headers: init.headers || {}, body };
    fetchCalls.push(call);
    return handler(call, fetchCalls.length - 1);
  });
}

describe("Live wire: user prompt reaches the real HTTP JSON body (OpenAI / Anthropic / Gemini)", () => {
  it("OpenAI: 'whats 2+2' is serialized into messages + lean tool schemas are sent", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-wire-openai-"));
    installFetch(() => openaiText("4"));

    try {
      const entries = [{ id: "e1", name: "primary", url: "http://127.0.0.1:59999/v1", protocol: "openai", model: "free-model", apiKey: "k" }];
      const adapters = createLiveAdapters({ entries, settings: closedLocalSettings(tmp), sessionId: "s-wire" });
      const events = [];
      const res = await runTurn({
        ...adapters,
        userText: "whats 2+2",
        mode: "auto",
        entries,
        settings: closedLocalSettings(tmp),
        onEvent: (e) => events.push(e),
      });

      expect(res.ok).toBe(true);
      expect(res.text).toBe("4");
      const toPrimary = primaryCalls();
      expect(toPrimary.length).toBe(1);
      const body = toPrimary[0].body;
      const userMsg = body.messages.find((m) => m.role === "user");
      expect(userMsg).toBeTruthy();
      expect(JSON.stringify(userMsg.content)).toContain("whats 2+2");
      expect(body.stream).toBe(true);
      // lean core tool set actually sent
      expect(Array.isArray(body.tools)).toBe(true);
      const names = body.tools.map((t) => t.function.name);
      for (const core of ["read_file", "edit_file", "write_file", "run_command", "grep"]) {
        expect(names).toContain(core);
      }
      // token streamed exactly once
      expect(events.filter((e) => typeof e.token === "string").map((e) => e.token).join("")).toBe("4");
      expect(events.some((e) => e.done === true)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Anthropic: user text lands in messages[] content and tools use input_schema", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-wire-anth-"));
    installFetch(() => anthropicText("4"));
    try {
      const entries = [{ id: "e1", name: "anth", url: "http://127.0.0.1:59999", protocol: "anthropic", model: "claude-free", apiKey: "k" }];
      const adapters = createLiveAdapters({ entries, settings: closedLocalSettings(tmp), sessionId: "s-anth" });
      const res = await runTurn({ ...adapters, userText: "whats 2+2", mode: "auto", entries, settings: closedLocalSettings(tmp) });
      expect(res.text).toBe("4");
      const body = primaryCalls()[0].body;
      const flat = JSON.stringify(body.messages);
      expect(flat).toContain("whats 2+2");
      expect(body.system).toContain("Ket");
      expect(Array.isArray(body.tools)).toBe(true);
      expect(body.tools[0]).toHaveProperty("input_schema");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Gemini: user text lands in contents[].parts[] and tools use functionDeclarations", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-wire-gem-"));
    installFetch(() => geminiText("4"));
    try {
      const entries = [{ id: "e1", name: "gem", url: "http://127.0.0.1:59999", protocol: "gemini", model: "gemini-free", apiKey: "k" }];
      const adapters = createLiveAdapters({ entries, settings: closedLocalSettings(tmp), sessionId: "s-gem" });
      const res = await runTurn({ ...adapters, userText: "whats 2+2", mode: "auto", entries, settings: closedLocalSettings(tmp) });
      expect(res.text).toBe("4");
      const body = primaryCalls()[0].body;
      expect(JSON.stringify(body.contents)).toContain("whats 2+2");
      expect(body.systemInstruction.parts[0].text).toContain("Ket");
      expect(body.tools[0].functionDeclarations.some((f) => f.name === "edit_file")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("hard guard: refuses to hit the network when no non-empty user message exists", async () => {
    installFetch(() => openaiText("should not happen"));
    const adapters = createLiveAdapters({
      entries: [{ id: "e1", url: "http://127.0.0.1:59999/v1", protocol: "openai", model: "m", apiKey: "k" }],
      settings: closedLocalSettings(process.cwd()),
    });
    await expect(
      adapters.callModel({ messages: [{ role: "user", content: "" }], systemPrompt: "sys" })
    ).rejects.toThrow(/wire guard/i);
    expect(fetchCalls.length).toBe(0);
  });
});

describe("Live wire: 5-turn conversation with tool round-trip and 429 failover", () => {
  it("keeps valid payloads, parses tool calls, emits tokens once, and rotates to the backup entry", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-wire-5-"));
    fs.writeFileSync(path.join(tmp, "app.js"), "const greeting = 'hello';\nconsole.log(greeting);\n", "utf8");

    const entries = [
      { id: "a", name: "primary", url: "http://127.0.0.1:59999/a", protocol: "openai", model: "m-a", apiKey: "ka" },
      { id: "b", name: "backup", url: "http://127.0.0.1:59999/b", protocol: "openai", model: "m-b", apiKey: "kb" },
    ];

    let scriptIdx = 0;
    const scripts = [
      () => openaiText("Hello! I am ready."),
      () => openaiToolCalls([{ id: "call_read_1", name: "read_file", args: { path: "app.js" } }]),
      (call) => {
        // Tool result must round-trip back in OpenAI wire format
        const toolMsg = call.body.messages.find((m) => m.role === "tool");
        expect(toolMsg).toBeTruthy();
        expect(toolMsg.tool_call_id).toBe("call_read_1");
        expect(String(toolMsg.content)).toContain("const greeting");
        return openaiText("The file says hello.");
      },
      () => openaiText("Great."),
      (call) => {
        expect(call.url).toContain("/a/");
        return new Response("rate limited", { status: 429 });
      },
      (call) => {
        expect(call.url).toContain("/b/");
        expect(JSON.stringify(call.body.messages)).toContain("check again please");
        return openaiText("Backup reply.");
      },
      () => openaiText("You are welcome."),
    ];
    installFetch((call) => scripts[scriptIdx++](call));

    const settings = closedLocalSettings(tmp);
    const adapters = createLiveAdapters({ entries, settings, sessionId: "s-5" });
    const history = [];

    const historyMsgs = () => history.map((m) => ({ role: m.role, text: m.text }));

    try {
      // Turn 1 — chat
      let events = [];
      const t1 = await runTurn({ ...adapters, userText: "hi there, can you hear me clearly today?", history: historyMsgs(), mode: "auto", entries, settings, onEvent: (e) => events.push(e) });
      expect(t1.text).toBe("Hello! I am ready.");
      expect(events.filter((e) => typeof e.token === "string").map((e) => e.token).join("")).toBe("Hello! I am ready.");
      history.push({ role: "user", text: "hi there, can you hear me clearly today?" }, { role: "assistant", text: t1.text });

      // Turn 2 — tool call + tool result round trip
      events = [];
      const t2 = await runTurn({ ...adapters, userText: "read app.js and tell me what it does", history: historyMsgs(), mode: "auto", entries, settings, onEvent: (e) => events.push(e) });
      expect(t2.text).toBe("The file says hello.");
      expect(t2.toolResults.length).toBe(1);
      expect(t2.toolResults[0].name).toBe("read_file");
      expect(t2.toolResults[0].result.content).toContain("const greeting");
      expect(events.filter((e) => typeof e.token === "string").map((e) => e.token).join("")).toBe("The file says hello.");
      expect(events.some((e) => e.tool && e.tool.name === "read_file" && e.tool.state === "done")).toBe(true);
      // second HTTP request for turn 2 carried the assistant tool_calls + tool result
      const step2Body = fetchCalls[2].body;
      expect(step2Body.messages.some((m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls[0].id === "call_read_1")).toBe(true);
      history.push({ role: "user", text: "read app.js and tell me what it does" }, { role: "assistant", text: t2.text });

      // Turn 3 — short follow-up with history
      events = [];
      const t3 = await runTurn({ ...adapters, userText: "ok", history: historyMsgs(), mode: "auto", entries, settings, onEvent: (e) => events.push(e) });
      expect(t3.text).toBe("Great.");
      expect(events.filter((e) => typeof e.token === "string").map((e) => e.token).join("")).toBe("Great.");
      const t3Body = fetchCalls[fetchCalls.length - 1].body;
      expect(JSON.stringify(t3Body.messages)).toContain("Hello! I am ready.");
      expect(JSON.stringify(t3Body.messages)).toContain("ok");
      history.push({ role: "user", text: "ok" }, { role: "assistant", text: t3.text });

      // Turn 4 — primary returns 429 -> failover to backup entry
      const beforeTurn4 = fetchCalls.length;
      events = [];
      const t4 = await runTurn({ ...adapters, userText: "check again please and confirm", history: historyMsgs(), mode: "auto", entries, settings, onEvent: (e) => events.push(e) });
      expect(t4.text).toBe("Backup reply.");
      const turn4Calls = fetchCalls.slice(beforeTurn4);
      expect(turn4Calls.length).toBe(2);
      expect(turn4Calls[0].url).toContain("/a/");
      expect(turn4Calls[1].url).toContain("/b/");
      for (const c of turn4Calls) {
        expect(JSON.stringify(c.body.messages)).toContain("check again please");
      }
      expect(events.filter((e) => typeof e.token === "string").map((e) => e.token).join("")).toBe("Backup reply.");
      history.push({ role: "user", text: "check again please and confirm" }, { role: "assistant", text: t4.text });

      // Turn 5 — recovery on primary
      events = [];
      const t5 = await runTurn({ ...adapters, userText: "thanks a lot for the help today", history: historyMsgs(), mode: "auto", entries, settings, onEvent: (e) => events.push(e) });
      expect(t5.text).toBe("You are welcome.");
      expect(events.filter((e) => typeof e.token === "string").map((e) => e.token).join("")).toBe("You are welcome.");
      expect(events.some((e) => e.done === true)).toBe(true);

      // Every HTTP payload in the whole 5-turn run was valid JSON with at least one non-empty user/system message.
      expect(fetchCalls.length).toBe(7);
      for (const c of fetchCalls) {
        expect(Array.isArray(c.body.messages)).toBe(true);
        expect(c.body.messages.length).toBeGreaterThan(0);
        expect(c.body.model).toBeTruthy();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Live wire: coding turn in a temp git repo with checkpoint + rollback", () => {
  it("reads, edits via real tool-call parsing, runs node --check, emits tier/tool/diff, and undo restores the file", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-wire-code-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-wire-data-"));
    execSync("git init", { cwd: tmp, stdio: "pipe" });
    execSync('git config user.email "t@local" && git config user.name "T"', { cwd: tmp, stdio: "pipe" });
    fs.writeFileSync(path.join(tmp, "app.js"), "const val = 1;\n", "utf8");
    execSync("git add app.js && git commit -m init", { cwd: tmp, stdio: "pipe" });

    const entries = [{ id: "a", name: "primary", url: "http://127.0.0.1:59999/v1", protocol: "openai", model: "m-a", apiKey: "ka" }];
    const settings = closedLocalSettings(tmp);
    const sessionId = "s-code";
    const stores = { checkpoints: new Checkpoints(dataDir) };
    const adapters = createLiveAdapters({ entries, settings, stores, sessionId });

    let scriptIdx = 0;
    const scripts = [
      () => openaiToolCalls([{ id: "c_read", name: "read_file", args: { path: "app.js" } }]),
      (call) => {
        const toolMsg = call.body.messages.find((m) => m.role === "tool");
        expect(toolMsg.tool_call_id).toBe("c_read");
        expect(toolMsg.content).toContain("const val = 1;");
        return openaiToolCalls([{ id: "c_edit", name: "edit_file", args: { path: "app.js", old_string: "val = 1", new_string: "val = 2" } }]);
      },
      (call) => {
        const toolMsgs = call.body.messages.filter((m) => m.role === "tool");
        expect(toolMsgs.some((m) => m.tool_call_id === "c_edit" && String(m.content).includes('"ok":true'))).toBe(true);
        return openaiToolCalls([{ id: "c_check", name: "run_command", args: { command: "node --check app.js" } }]);
      },
      (call) => {
        const toolMsgs = call.body.messages.filter((m) => m.role === "tool");
        expect(toolMsgs.some((m) => m.tool_call_id === "c_check" && String(m.content).includes('"ok":true'))).toBe(true);
        return openaiText("Updated val to 2 in app.js and verified with node --check.");
      },
    ];
    installFetch((call) => scripts[scriptIdx++](call));

    const events = [];
    try {
      const res = await runTurn({
        ...adapters,
        userText: "Update app.js so val is 2, then run node --check app.js",
        mode: "auto",
        entries,
        settings,
        onEvent: (e) => events.push(e),
      });

      expect(res.ok).toBe(true);
      expect(fs.readFileSync(path.join(tmp, "app.js"), "utf8")).toBe("const val = 2;\n");
      expect(fetchCalls.length).toBe(4);

      // Every request carried the user's goal (guard against empty-user-message regressions)
      for (const c of fetchCalls) {
        expect(JSON.stringify(c.body.messages)).toContain("Update app.js so val is 2");
      }

      expect(events.some((e) => e.tier === "cloud" && e.model === "m-a")).toBe(true);
      expect(events.some((e) => e.tool && e.tool.name === "edit_file" && e.tool.state === "done" && e.tool.result.ok === true)).toBe(true);
      const diffEvt = events.find((e) => e.diff);
      expect(diffEvt).toBeTruthy();
      expect(diffEvt.diff.files).toEqual(["app.js"]);
      expect(diffEvt.diff.patch).toContain("+const val = 2;");
      expect(diffEvt.diff.checkpointId).toBeTruthy();

      // Checkpoint was created on disk before the edit, and rollback restores the original file
      expect(stores.checkpoints.has(sessionId)).toBe(true);
      const undo = await stores.checkpoints.undo(tmp, sessionId);
      expect(undo.ok).toBe(true);
      expect(fs.readFileSync(path.join(tmp, "app.js"), "utf8").replace(/\r\n/g, "\n")).toBe("const val = 1;\n");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
