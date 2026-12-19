import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const eventLogMod = require("../../electron/engine/event-log.cjs");
const providers = require("../../electron/providers.cjs");
const { createLiveAdapters } = require("../../electron/engine/adapters.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");
const { runDoctor } = require("../../scripts/doctor.cjs");

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ket-eventlog-${name}-`));
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });
const readLines = (file) =>
  fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

const LOCAL_ENTRY = {
  id: "local",
  name: "qwen",
  url: "http://127.0.0.1:8080/v1",
  protocol: "openai",
  model: "qwen4-35b-a3b",
  apiKey: "",
};
const CLOUD_ENTRY = {
  id: "cloud",
  name: "My model",
  url: "http://127.0.0.1:31415/v1/chat/completions",
  protocol: "openai",
  model: "auto:faster",
  apiKey: "super-secret-key-123",
};

function goodDoctorCallModel() {
  return vi.fn(async ({ messages, tools }) => {
    const last = messages[messages.length - 1];
    if (Array.isArray(tools) && tools.length) {
      return { text: "", toolCalls: [{ id: "call-1", name: "echo", args: { text: "ping" } }] };
    }
    if (last?.role === "tool") return { text: "ping", toolCalls: [] };
    return { text: "pong", toolCalls: [] };
  });
}

describe("Task 3: engine event log", () => {
  it("writes timestamped JSON lines with event type, session/turn ids, and redacts keys, auth headers, URLs, errors", async () => {
    const dir = tmpDir("redact");
    const file = path.join(dir, "events.log");
    try {
      const log = eventLogMod.createEventLog({
        path: file,
        sessionId: "session-1",
        turnId: "turn-1",
        secrets: ["my-exact-secret-123456"],
      });
      log.log("error", {
        message:
          "401 for https://api.example.com/v1/chat?api_key=sk-live-secret999&keep=1 with Bearer abcdef123456 and my-exact-secret-123456",
        authorization: "Bearer topsecret-auth",
        "x-api-key": "header-key-123456",
        url: "https://user:pass@api.example.com/v1?token=tok-123456&x=2",
        prompt: "PROMPT_MUST_NOT_APPEAR",
        messages: [{ role: "user", content: "MESSAGE_MUST_NOT_APPEAR" }],
        reply: "REPLY_MUST_NOT_APPEAR",
        content: "FILE_CONTENT_MUST_NOT_APPEAR",
        args: { path: "secret-args-path.txt" },
        toolArgs: "TOOL_ARGS_MUST_NOT_APPEAR",
        nested: { content: "NESTED_CONTENT_MUST_NOT_APPEAR", ok: true },
      });
      const child = log.child({ turnId: "turn-2" });
      child.log("turn_start", { mode: "auto" });
      await log.flush();

      const raw = fs.readFileSync(file, "utf8");
      for (const leaked of [
        "sk-live-secret999",
        "abcdef123456",
        "my-exact-secret-123456",
        "topsecret-auth",
        "header-key-123456",
        "tok-123456",
        "user:pass@",
        "PROMPT_MUST_NOT_APPEAR",
        "MESSAGE_MUST_NOT_APPEAR",
        "REPLY_MUST_NOT_APPEAR",
        "FILE_CONTENT_MUST_NOT_APPEAR",
        "secret-args-path.txt",
        "TOOL_ARGS_MUST_NOT_APPEAR",
        "NESTED_CONTENT_MUST_NOT_APPEAR",
      ]) {
        expect(raw).not.toContain(leaked);
      }
      expect(raw).toContain("[redacted]");
      expect(raw).not.toContain("[redacted]]");

      const lines = readLines(file);
      expect(lines).toHaveLength(2);
      expect(lines[0].ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(lines[0].event).toBe("error");
      expect(lines[0].sessionId).toBe("session-1");
      expect(lines[0].turnId).toBe("turn-1");
      expect(lines[0].authorization).toBe("[redacted]");
      expect(lines[0]["x-api-key"]).toBe("[redacted]");
      expect(lines[0].url).toContain("x=2");
      expect(lines[0].nested).toEqual({ ok: true });
      expect(lines[0]).not.toHaveProperty("prompt");
      expect(lines[0]).not.toHaveProperty("messages");
      expect(lines[0]).not.toHaveProperty("reply");
      expect(lines[0]).not.toHaveProperty("content");
      expect(lines[0]).not.toHaveProperty("args");
      expect(lines[0]).not.toHaveProperty("toolArgs");
      expect(lines[1].event).toBe("turn_start");
      expect(lines[1].sessionId).toBe("session-1");
      expect(lines[1].turnId).toBe("turn-2");
      expect(lines[1].mode).toBe("auto");
    } finally {
      rm(dir);
    }
  });

  it("resolves the default APPDATA path and rotates at 5 MB keeping one old file", async () => {
    expect(eventLogMod.FILE_NAME).toBe("events.log");
    expect(eventLogMod.MAX_BYTES).toBe(5 * 1024 * 1024);
    const dir = tmpDir("rotate");
    try {
      const expected = path.join("C:\\Users\\test\\AppData\\Roaming", "KetCode", "events.log");
      expect(eventLogMod.resolveEventLogPath({ env: { APPDATA: "C:\\Users\\test\\AppData\\Roaming" } })).toBe(expected);
      expect(eventLogMod.resolveEventLogPath({ dataDir: dir })).toBe(path.join(dir, "events.log"));
      expect(eventLogMod.resolveEventLogPath({ path: "C:\\custom\\my.log", env: { APPDATA: "C:\\x" } })).toBe("C:\\custom\\my.log");

      const file = path.join(dir, "events.log");
      const log = eventLogMod.createEventLog({ path: file, maxBytes: 300, sessionId: "s", turnId: "t" });
      for (let i = 0; i < 25; i += 1) {
        log.log("marker", { index: i, pad: "x".repeat(80) });
      }
      await log.flush();
      const oldFile = path.join(dir, "events.log.1");
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.existsSync(oldFile)).toBe(true);
      expect(fs.existsSync(path.join(dir, "events.log.2"))).toBe(false);
      const current = readLines(file);
      const old = readLines(oldFile);
      expect(current.length).toBeGreaterThan(0);
      expect(old.length).toBeGreaterThan(0);
      const maxCurrent = Math.max(...current.map((e) => e.index));
      const minCurrent = Math.min(...current.map((e) => e.index));
      const maxOld = Math.max(...old.map((e) => e.index));
      expect(minCurrent).toBeGreaterThan(maxOld);
      expect(maxCurrent).toBe(24);
      expect(fs.statSync(file).size).toBeLessThanOrEqual(300);
    } finally {
      rm(dir);
    }
  });

  it("does not throw or reject when the log path is unwritable", async () => {
    const dir = tmpDir("unwritable");
    try {
      const blocker = path.join(dir, "not-a-directory");
      fs.writeFileSync(blocker, "file", "utf8");
      const bad = eventLogMod.createEventLog({ path: path.join(blocker, "events.log") });
      expect(() => bad.log("turn_start", { mode: "auto" })).not.toThrow();
      await expect(bad.flush()).resolves.toBeUndefined();
      expect(fs.existsSync(path.join(blocker, "events.log"))).toBe(false);

      // A directory used as the log file path is also unwritable.
      const dirTarget = eventLogMod.createEventLog({ path: dir });
      expect(() => dirTarget.log("error", { message: "boom" })).not.toThrow();
      await expect(dirTarget.flush()).resolves.toBeUndefined();
    } finally {
      rm(dir);
    }
  });

  it("logs returned model name, max_tokens, finish_reason, duration, HTTP status, usage, fallback, tool calls, and turn start/end", async () => {
    const dir = tmpDir("model");
    const file = path.join(dir, "events.log");
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const spy = vi.spyOn(providers, "completeWithFallback");
    try {
      // First entry fails with 429 -> fallback to the second entry which reports a different returned model.
      spy.mockImplementation(async (cfg) => {
        if (cfg.model === "auto:faster") {
          const err = new Error("429 Rate limited for key sk-live-secret999");
          err.status = 429;
          throw err;
        }
        return {
          text: "ok",
          toolCalls: [],
          model: "openai/gpt-oss-120b",
          stop: "stop",
          finishReason: "stop",
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
          status: 200,
        };
      });
      const backupEntry = {
        id: "backup",
        name: "Backup model",
        url: "https://api.example.com/v1",
        protocol: "openai",
        model: "backup-model",
        apiKey: "backup-secret-key-123456",
      };
      const adapters = createLiveAdapters({
        entries: [CLOUD_ENTRY, backupEntry],
        settings: { projects: { current: ws } },
      });
      const log = eventLogMod.createEventLog({ path: file, sessionId: "sess-9", turnId: "turn-9" });
      await runTurn({
        userText: "Please list the project folder and tell me what you see",
        mode: "auto",
        settings: { projects: { current: ws } },
        entries: [CLOUD_ENTRY, backupEntry],
        callModel: adapters.callModel,
        eventLog: log,
        sessionId: "sess-9",
        turnId: "turn-9",
        ctx: {},
      });
      await log.flush();

      const raw = fs.readFileSync(file, "utf8");
      expect(raw).not.toContain("sk-live-secret999");
      expect(raw).not.toContain("backup-secret-key-123456");
      expect(raw).not.toContain("Please list the project folder");
      expect(raw).not.toContain("\"text\":\"ok\""); // reply text not logged

      const events = readLines(file);
      expect(events.some((e) => e.event === "turn_start")).toBe(true);
      expect(events.some((e) => e.event === "turn_end")).toBe(true);
      expect(events.every((e) => e.sessionId === "sess-9" && e.turnId === "turn-9")).toBe(true);

      const modelCalls = events.filter((e) => e.event === "model_call");
      expect(modelCalls.length).toBeGreaterThanOrEqual(2);
      const success = modelCalls.find((e) => e.returned_model === "openai/gpt-oss-120b");
      expect(success).toBeTruthy();
      expect(success.provider).toBe("Backup model");
      expect(success.requested_model).toBe("backup-model");
      expect(success.max_tokens).toBe(1200); // concise chat budget cap applied before provider call
      expect(success.finish_reason).toBe("stop");
      expect(success.http_status).toBe(200);
      expect(success.usage).toEqual({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 });
      expect(typeof success.duration_ms).toBe("number");
      expect(success.ok).toBe(true);

      const failed = modelCalls.find((e) => e.ok === false);
      expect(failed).toBeTruthy();
      expect(failed.provider).toBe("My model");
      expect(failed.requested_model).toBe("auto:faster");
      expect(failed.http_status).toBe(429);
      expect(failed.error).toMatch(/429/);
      expect(failed.error).not.toContain("sk-live-secret999");

      const fallback = events.find((e) => e.event === "fallback");
      expect(fallback).toBeTruthy();
      expect(fallback.from_provider).toBe("My model");
      expect(fallback.to_provider).toBe("Backup model");
      expect(fallback.reason).toMatch(/429/);
    } finally {
      spy.mockRestore();
      rm(dir);
    }
  });

  it("logs tool calls with name, ok/fail, and duration but never tool arguments or file contents", async () => {
    const dir = tmpDir("tools");
    const file = path.join(dir, "events.log");
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "secret-file.txt"), "SECRET_FILE_CONTENT", "utf8");
    try {
      const log = eventLogMod.createEventLog({ path: file, sessionId: "s2", turnId: "t2" });
      let step = 0;
      const callModel = vi.fn(async () => {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [
              { id: "r1", name: "read_file", args: { path: "secret-file.txt", extra: "ARG_VALUE_SHOULD_NOT_LOG" } },
            ],
          };
        }
        return { text: "done", toolCalls: [] };
      });
      await runTurn({
        userText: "Please read secret-file.txt and tell me what it contains",
        mode: "auto",
        settings: { projects: { current: ws } },
        callModel,
        eventLog: log,
      });
      await log.flush();

      const raw = fs.readFileSync(file, "utf8");
      expect(raw).not.toContain("ARG_VALUE_SHOULD_NOT_LOG");
      expect(raw).not.toContain("SECRET_FILE_CONTENT");
      expect(raw).not.toContain("secret-file.txt");
      const events = readLines(file);
      const tool = events.find((e) => e.event === "tool_call");
      expect(tool).toBeTruthy();
      expect(tool.tool).toBe("read_file");
      expect(tool.ok).toBe(true);
      expect(typeof tool.duration_ms).toBe("number");
      expect(tool).not.toHaveProperty("args");
      expect(tool).not.toHaveProperty("content");
    } finally {
      rm(dir);
    }
  });

  it("logs each doctor result with status, model, latency, and no secrets or prompts", async () => {
    const dir = tmpDir("doctor");
    const file = path.join(dir, "events.log");
    try {
      const callModel = vi.fn(async ({ messages, tools, onEvent }) => {
        const last = messages[messages.length - 1];
        if (Array.isArray(tools) && tools.length) {
          return { text: "", toolCalls: [{ id: "call-1", name: "echo", args: { text: "ping" } }] };
        }
        if (last?.role === "tool") return { text: "ping", toolCalls: [] };
        if (last?.images?.length) onEvent?.({ tier: "local", model: "qwen", responseModel: "qwen4-35b-a3b" });
        else onEvent?.({ tier: "cloud", model: "auto:faster", responseModel: "openai/gpt-oss-120b" });
        return { text: "pong", toolCalls: [] };
      });
      const res = await runDoctor({
        entries: [LOCAL_ENTRY, CLOUD_ENTRY],
        settings: {},
        eventsLogPath: file,
        print: () => {},
        createAdapters: ({ provider }) =>
          provider === "web"
            ? { askWeb: vi.fn(async () => ({ ok: true, service: "gemini", answer: "pong" })) }
            : { callModel },
      });
      expect(res.exitCode).toBe(0);

      const raw = fs.readFileSync(file, "utf8");
      expect(raw).not.toContain("super-secret-key-123");
      expect(raw).not.toContain("Reply with the single word: pong");
      expect(raw).not.toContain("Call the echo tool");
      const events = readLines(file);
      expect(events).toHaveLength(4);
      expect(events.map((e) => e.provider)).toEqual(["local", "cloud", "web", "image"]);
      expect(events.every((e) => e.event === "doctor_result")).toBe(true);
      expect(events.every((e) => typeof e.latency_ms === "number")).toBe(true);
      expect(events.every((e) => typeof e.status === "string")).toBe(true);
      expect(events.every((e) => e.sessionId === "doctor")).toBe(true);
      expect(typeof events[0].turnId).toBe("string");
      const cloud = events.find((e) => e.provider === "cloud");
      expect(cloud.status).toBe("PASS");
      expect(cloud.model).toBe("openai/gpt-oss-120b");
      expect(cloud.entry).toBe("My model");
    } finally {
      rm(dir);
    }
  });
});
