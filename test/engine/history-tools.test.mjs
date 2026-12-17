import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runTurn } = require("../../electron/engine/index.cjs");
const { compactOlderMessages } = require("../../electron/engine/context.cjs");
const { openaiBody, requestBody } = require("../../electron/providers.cjs");

let historyMod = null;
try {
  historyMod = require("../../electron/engine/history.cjs");
} catch {
  historyMod = null;
}

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ket-history-${name}-`));
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

// Protocol-agnostic check: every assistant tool call is followed by matching tool result(s)
// in call order, and no tool result appears without an immediately preceding tool-call message.
function toolPairsValid(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const expected = [];
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (m?.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length) {
      if (expected.length) return false;
      for (const tc of m.toolCalls) expected.push({ id: tc.id, name: tc.name });
      const results = [];
      let j = i + 1;
      while (j < list.length && list[j]?.role === "tool") {
        results.push(list[j]);
        j += 1;
      }
      if (results.length !== expected.length) return false;
      for (let k = 0; k < expected.length; k += 1) {
        const call = expected[k];
        const res = results[k];
        if (call.id != null && res.toolCallId != null && res.toolCallId !== call.id) return false;
        const resName = res.name ?? res.toolName;
        if (call.name && resName && resName !== call.name) return false;
      }
      expected.length = 0;
      i = j - 1;
      continue;
    }
    if (m?.role === "tool") return false; // orphan result
  }
  return expected.length === 0;
}

// OpenAI wire format: each assistant tool_calls group is followed by role:tool messages
// with matching tool_call_id values in order.
function openaiPairsValid(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (m?.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const ids = m.tool_calls.map((tc) => tc.id);
      const results = [];
      let j = i + 1;
      while (j < list.length && list[j]?.role === "tool") {
        results.push(list[j]);
        j += 1;
      }
      if (results.length !== ids.length) return false;
      for (let k = 0; k < ids.length; k += 1) {
        if (results[k].tool_call_id !== ids[k]) return false;
        if (!results[k].content) return false;
      }
      i = j - 1;
      continue;
    }
    if (m?.role === "tool") return false;
  }
  return true;
}

// Gemini wire format: model functionCall parts are followed by user functionResponse parts
// with matching names in order.
function geminiPairsValid(contents) {
  const list = Array.isArray(contents) ? contents : [];
  for (let i = 0; i < list.length; i += 1) {
    const c = list[i];
    const calls = (c?.parts ?? []).filter((p) => p.functionCall).map((p) => p.functionCall);
    if (calls.length) {
      const responses = [];
      let j = i + 1;
      while (j < list.length) {
        const resps = (list[j]?.parts ?? []).filter((p) => p.functionResponse).map((p) => p.functionResponse);
        if (!resps.length) break;
        responses.push(...resps);
        j += 1;
      }
      if (responses.length !== calls.length) return false;
      for (let k = 0; k < calls.length; k += 1) {
        if (calls[k].name !== responses[k].name) return false;
        if (!responses[k].response) return false;
      }
      i = j - 1;
      continue;
    }
    if ((c?.parts ?? []).some((p) => p.functionResponse)) return false;
  }
  return true;
}

describe("Cross-turn tool history", () => {
  it("turn 1 returns structured tool history with assistant calls and matching tool results", async () => {
    const ws = tmpDir("turn1");
    try {
      let step = 0;
      const callModel = vi.fn(async () => {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [
              { id: "call_a", name: "write_file", args: { path: "a.txt", content: "A" } },
              { id: "call_b", name: "write_file", args: { path: "b.txt", content: "B" } },
              { id: "call_c", name: "run_command", args: { command: "echo ok" } },
            ],
          };
        }
        return { text: "Created both files.", toolCalls: [] };
      });
      const res = await runTurn({
        userText: "Create a.txt and b.txt, then run echo",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel,
      });

      expect(res.ok).toBe(true);
      expect(Array.isArray(res.toolHistory)).toBe(true);
      expect(toolPairsValid(res.toolHistory)).toBe(true);
      const callMsgs = res.toolHistory.filter((m) => m.role === "assistant" && m.toolCalls?.length);
      expect(callMsgs).toHaveLength(1);
      expect(callMsgs[0].toolCalls.map((tc) => tc.name)).toEqual(["write_file", "write_file", "run_command"]);
      const toolMsgs = res.toolHistory.filter((m) => m.role === "tool");
      expect(toolMsgs.map((m) => m.toolCallId)).toEqual(["call_a", "call_b", "call_c"]);
      expect(toolMsgs.every((m) => typeof m.content === "string" && m.content.length > 0)).toBe(true);
    } finally {
      rm(ws);
    }
  });

  it("turn 2 request includes previous turn tool calls and results from saved session history", async () => {
    const ws = tmpDir("turn2");
    try {
      expect(historyMod).toBeTruthy();
      let step = 0;
      const events = [];
      const turn1 = await runTurn({
        userText: "Create a.txt and list it",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: ws,
        onEvent: (e) => events.push(e),
        callModel: vi.fn(async () => {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                { id: "c1", name: "write_file", args: { path: "a.txt", content: "hello" } },
                { id: "c2", name: "run_command", args: { command: "echo ok" } },
              ],
            };
          }
          return { text: "Created a.txt and ran echo ok.", toolCalls: [] };
        }),
      });
      expect(turn1.ok).toBe(true);
      expect(turn1.toolHistory).toBeTruthy();

      // Mirror the renderer session: bot message carries UI tool cards and turn toolHistory.
      const savedSession = [
        { r: "u", text: "Create a.txt and list it" },
        {
          r: "b",
          text: turn1.text,
          tools: events.filter((e) => e.tool && e.tool.state === "done").map((e) => e.tool),
          toolHistory: turn1.toolHistory,
        },
      ];
      const history = historyMod.buildHistoryFromSession(savedSession, { includeToolMessages: true });
      expect(toolPairsValid(history)).toBe(true);
      expect(history.filter((m) => m.role === "tool")).toHaveLength(2);

      let captured = null;
      const turn2 = await runTurn({
        userText: "thanks, what did you just do?",
        history,
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "You asked me to create a.txt and echo ok.", toolCalls: [] };
        }),
      });
      expect(turn2.ok).toBe(true);
      expect(toolPairsValid(captured.messages)).toBe(true);

      const msgs = captured.messages;
      const prevUserIdx = msgs.findIndex(
        (m) => m.role === "user" && /Create a\.txt/.test(String(m.content ?? m.text ?? ""))
      );
      const callIdx = msgs.findIndex(
        (m, i) => i > prevUserIdx && m.role === "assistant" && m.toolCalls?.length
      );
      const toolIdx = msgs.findIndex((m, i) => i > callIdx && m.role === "tool");
      const nextUserIdx = msgs.findIndex(
        (m, i) => i > toolIdx && m.role === "user" && /thanks, what did you just do\?/.test(String(m.content ?? m.text ?? ""))
      );
      expect(prevUserIdx).toBeGreaterThanOrEqual(0);
      expect(callIdx).toBeGreaterThan(prevUserIdx);
      expect(toolIdx).toBeGreaterThan(callIdx);
      expect(nextUserIdx).toBeGreaterThan(toolIdx);
      expect(msgs[callIdx].toolCalls.map((tc) => tc.name)).toEqual(["write_file", "run_command"]);
      expect(msgs.slice(toolIdx, toolIdx + 2).map((m) => m.toolCallId)).toEqual(["c1", "c2"]);
    } finally {
      rm(ws);
    }
  });

  it("rebuilds tool history from saved UI tool cards when older sessions lack toolHistory", () => {
    expect(historyMod).toBeTruthy();
    const savedSession = [
      { r: "u", text: "do the work" },
      {
        r: "b",
        text: "Done.",
        tools: [
          { id: "u1", name: "write_file", args: { path: "a.txt" }, state: "done", result: { ok: true } },
          { id: "u2", name: "run_command", args: { command: "echo ok" }, state: "done", result: { ok: true } },
          { id: "u3", name: "write_file", args: { path: "b.txt" }, state: "running" },
        ],
      },
    ];
    const history = historyMod.buildHistoryFromSession(savedSession, { includeToolMessages: true });
    expect(toolPairsValid(history)).toBe(true);
    expect(history.filter((m) => m.role === "tool")).toHaveLength(2);
    expect(history.some((m) => m.role === "assistant" && m.text === "Done.")).toBe(true);
  });

  it("truncates large tool results in stored history and the next request", async () => {
    const ws = tmpDir("truncate");
    try {
      expect(historyMod).toBeTruthy();
      let step = 0;
      const turn1 = await runTurn({
        userText: "Print a very long line",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: vi.fn(async () => {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "big1", name: "run_command", args: { command: `node -e "console.log('x'.repeat(50000))"` } }],
            };
          }
          return { text: "Done printing.", toolCalls: [] };
        }),
      });
      expect(Array.isArray(turn1.toolHistory)).toBe(true);
      const toolMsg = turn1.toolHistory.find((m) => m.role === "tool");
      expect(toolMsg).toBeTruthy();
      expect(toolMsg.content.length).toBeLessThanOrEqual(historyMod.MAX_HISTORY_TOOL_RESULT_CHARS);
      expect(toolMsg.content).toContain("truncated");

      const history = historyMod.buildHistoryFromSession(
        [
          { r: "u", text: "Print a very long line" },
          { r: "b", text: turn1.text, toolHistory: turn1.toolHistory },
        ],
        { includeToolMessages: true }
      );
      let captured = null;
      await runTurn({
        userText: "what did the command print?",
        history,
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "A long line of x.", toolCalls: [] };
        }),
      });
      const sentTool = captured.messages.find((m) => m.role === "tool");
      expect(sentTool).toBeTruthy();
      expect(String(sentTool.content).length).toBeLessThanOrEqual(historyMod.MAX_HISTORY_TOOL_RESULT_CHARS);
    } finally {
      rm(ws);
    }
  });

  it("preserves tool results up to the read_file cap (12000) in later turns", async () => {
    const ws = tmpDir("preserve");
    try {
      expect(historyMod).toBeTruthy();
      const big = "y".repeat(5000);
      let step = 0;
      const turn1 = await runTurn({
        userText: "Print a medium line",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: vi.fn(async () => {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "med1", name: "run_command", args: { command: "echo x" } }],
            };
          }
          return { text: "Done.", toolCalls: [] };
        }),
      });
      // inject a 5000-char tool result
      const toolMsg = turn1.toolHistory.find((m) => m.role === "tool");
      toolMsg.content = big;
      toolMsg.text = big;

      const history = historyMod.buildHistoryFromSession(
        [
          { r: "u", text: "Print a medium line" },
          { r: "b", text: turn1.text, toolHistory: turn1.toolHistory },
        ],
        { includeToolMessages: true }
      );
      const sentTool = history.find((m) => m.role === "tool");
      expect(sentTool).toBeTruthy();
      expect(String(sentTool.content).length).toBe(5000);
    } finally {
      rm(ws);
    }
  });

  it("keeps tool calls paired after compaction of older history", async () => {
    const ws = tmpDir("compact");
    try {
      expect(historyMod).toBeTruthy();
      const raw = [];
      for (let i = 0; i < 12; i += 1) {
        raw.push({ role: "assistant", text: "", toolCalls: [{ id: `r${i}`, name: "read_file", args: { path: `f${i}.txt` } }] });
        raw.push({ role: "tool", name: "read_file", toolCallId: `r${i}`, content: `${i}:${"y".repeat(5000)}` });
      }
      raw.push({ role: "user", text: "next question" });
      const history = historyMod.normalizeToolHistory(raw);
      expect(toolPairsValid(history)).toBe(true);

      const compacted = compactOlderMessages(history, { contextTokens: 100 });
      expect(toolPairsValid(compacted)).toBe(true);
      expect(compacted.filter((m) => m.role === "tool")).toHaveLength(12);
      expect(compacted.some((m) => m.role === "tool" && /compacted/.test(String(m.content ?? m.text ?? "")))).toBe(true);

      let captured = null;
      await runTurn({
        userText: "follow up question",
        history,
        mode: "auto",
        entries: [{ id: "e1", url: "http://127.0.0.1:8080/v1", model: "qwen", contextTokens: 100 }],
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "ok", toolCalls: [] };
        }),
      });
      expect(toolPairsValid(captured.messages)).toBe(true);
      expect(captured.messages.filter((m) => m.role === "tool")).toHaveLength(12);
    } finally {
      rm(ws);
    }
  });

  it("keeps a matching result for every tool call after an abort", async () => {
    const ws = tmpDir("abort");
    try {
      expect(historyMod).toBeTruthy();
      const ctl = new AbortController();
      let step = 0;
      const res = await runTurn({
        userText: "Write two files",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: ws,
        signal: ctl.signal,
        onEvent: (e) => {
          if (e.tool && e.tool.state === "done") ctl.abort();
        },
        callModel: vi.fn(async () => {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                { id: "a1", name: "write_file", args: { path: "one.txt", content: "1" } },
                { id: "a2", name: "write_file", args: { path: "two.txt", content: "2" } },
              ],
            };
          }
          return { text: "done", toolCalls: [] };
        }),
      });

      expect(res.aborted).toBe(true);
      expect(Array.isArray(res.toolHistory)).toBe(true);
      expect(toolPairsValid(res.toolHistory)).toBe(true);
      const results = res.toolHistory.filter((m) => m.role === "tool");
      expect(results.map((m) => m.toolCallId)).toEqual(["a1", "a2"]);

      const history = historyMod.buildHistoryFromSession(
        [
          { r: "u", text: "Write two files" },
          { r: "b", text: "", toolHistory: res.toolHistory },
        ],
        { includeToolMessages: true }
      );
      expect(toolPairsValid(history)).toBe(true);

      const normalized = history.map((m) => ({ ...m, text: m.text ?? m.content ?? "" }));
      const oa = openaiBody({ model: "m", messages: normalized, stream: false });
      expect(openaiPairsValid(oa.messages)).toBe(true);
      const gm = requestBody({ protocol: "gemini", model: "m", messages: normalized, stream: false });
      expect(geminiPairsValid(gm.contents)).toBe(true);
    } finally {
      rm(ws);
    }
  });

  it("converts saved tool history to valid OpenAI and Gemini provider formats", () => {
    expect(historyMod).toBeTruthy();
    const history = historyMod.normalizeToolHistory([
      {
        role: "assistant",
        text: "",
        toolCalls: [
          { id: "p1", name: "write_file", args: { path: "a.txt", content: "A" } },
          { id: "p2", name: "run_command", args: { command: "echo ok" } },
        ],
      },
      { role: "tool", name: "write_file", toolCallId: "p1", content: JSON.stringify({ ok: true, path: "a.txt" }) },
      { role: "tool", name: "run_command", toolCallId: "p2", content: JSON.stringify({ ok: true, stdout: "ok" }) },
      { role: "assistant", text: "Created a.txt and ran echo ok." },
      { role: "user", text: "thanks, what did you just do?" },
    ]);
    expect(toolPairsValid(history)).toBe(true);
    const normalized = history.map((m) => ({
      role: m.role,
      text: m.text ?? m.content ?? "",
      ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
      ...(m.name ? { toolName: m.name } : {}),
    }));

    const oa = openaiBody({ model: "openai-model", messages: normalized, stream: false });
    expect(openaiPairsValid(oa.messages)).toBe(true);
    const gm = requestBody({ protocol: "gemini", model: "gemini-model", messages: normalized, stream: false });
    expect(geminiPairsValid(gm.contents)).toBe(true);
  });
});
