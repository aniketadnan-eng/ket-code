import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { appendEvent, readEvents } = require("../../electron/eventlog.cjs");
const { createLiveAdapters } = require("../../electron/engine/adapters.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");
const { runDoctor } = require("../../scripts/doctor.cjs");

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ket-${name}-`));
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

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

describe("Task 3: event log to events.log", () => {
  it("writes JSON lines, redacts keys/tokens, and rotates at the size limit", () => {
    const dir = tmpDir("evlog");
    try {
      appendEvent(dir, {
        kind: "tool",
        tool: "run_command",
        args: "echo sk-live-secret123456",
        apiKey: "super-secret-key-123",
        note: "Bearer abcdef123456",
      });
      appendEvent(dir, { kind: "error", message: "failed with api_key=supersecret999" });

      const file = path.join(dir, "events.log");
      const lines = fs.readFileSync(file, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      const first = JSON.parse(lines[0]);
      expect(first.ts).toBeTruthy();
      expect(first.kind).toBe("tool");
      const raw = fs.readFileSync(file, "utf8");
      expect(raw).not.toContain("sk-live-secret123456");
      expect(raw).not.toContain("super-secret-key-123");
      expect(raw).not.toContain("abcdef123456");
      expect(raw).not.toContain("supersecret999");
      expect(raw).toContain("[redacted]");

      for (let i = 0; i < 20; i += 1) {
        appendEvent(dir, { kind: "tool", i, text: "x".repeat(80) }, { maxBytes: 500 });
      }
      expect(fs.existsSync(path.join(dir, "events.log.1"))).toBe(true);
      const rotated = fs
        .readFileSync(path.join(dir, "events.log.1"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(rotated.length).toBeGreaterThan(0);
      expect(() => JSON.parse(rotated[0])).not.toThrow();
      const current = fs
        .readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(current.length).toBeGreaterThan(0);
      expect(() => JSON.parse(current[0])).not.toThrow();

      expect(appendEvent(null, { kind: "x" })).toBe(false);
    } finally {
      rm(dir);
    }
  });

  it("captures the model returned by the provider when available, not just the configured entry model", async () => {
    const providers = require("../../electron/providers.cjs");
    const parsed = providers.parseResponse("openai", {
      model: "router-picked-model",
      choices: [{ message: { content: "hi" } }],
    });
    expect(parsed.model).toBe("router-picked-model");

    const spy = vi.spyOn(providers, "completeWithFallback").mockResolvedValue({
      text: "ok",
      toolCalls: [],
      model: "router-picked-model",
    });
    try {
      const events = [];
      const adapters = createLiveAdapters({
        entries: [
          {
            id: "cloud",
            url: "https://api.example.com/v1",
            protocol: "openai",
            model: "auto:faster",
            apiKey: "sk-secret-123456",
          },
        ],
        settings: {},
      });
      const res = await adapters.callModel({
        messages: [{ role: "user", content: "hi" }],
        onEvent: (e) => events.push(e),
      });
      expect(res.text).toBe("ok");
      expect(res.model).toBe("router-picked-model");
      expect(events).toContainEqual({
        tier: "cloud",
        model: "auto:faster",
        responseModel: "router-picked-model",
      });
      expect(JSON.stringify(events)).not.toContain("sk-secret-123456");
    } finally {
      spy.mockRestore();
    }
  });

  it("logs tier + returned model, tool calls with args summary, errors, and maxSteps pause", async () => {
    const dir = tmpDir("evlog-run");
    try {
      let step = 0;
      const callModel = vi.fn(async ({ onEvent }) => {
        onEvent?.({ tier: "cloud", model: "auto:faster", responseModel: "router-picked-9" });
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [
              {
                id: "w1",
                name: "write_file",
                args: { path: "a.js", content: "const x = 1;", apiKey: "sk-tool-secret-123456" },
              },
            ],
          };
        }
        return { text: "done", toolCalls: [] };
      });
      await runTurn({
        userText: "create a.js with a value",
        mode: "auto",
        settings: { projects: { current: dir } },
        ctx: { dataDir: dir },
        callModel,
      });

      let events = readEvents(dir);
      expect(
        events.some(
          (e) =>
            e.kind === "tier" &&
            e.tier === "cloud" &&
            e.model === "auto:faster" &&
            e.responseModel === "router-picked-9"
        )
      ).toBe(true);
      const tool = events.find((e) => e.kind === "tool" && e.tool === "write_file");
      expect(tool).toBeTruthy();
      expect(tool.args).toContain("path=a.js");
      expect(tool.ok).toBe(true);
      expect(fs.readFileSync(path.join(dir, "events.log"), "utf8")).not.toContain("sk-tool-secret-123456");

      // Error event.
      const errCall = vi.fn(async () => ({ text: "Error: provider exploded", error: true }));
      await runTurn({
        userText: "do something useful now",
        mode: "auto",
        settings: { projects: { current: dir } },
        ctx: { dataDir: dir },
        callModel: errCall,
      });
      events = readEvents(dir);
      expect(events.some((e) => e.kind === "error" && /provider exploded/.test(e.message || ""))).toBe(true);

      // maxSteps pause.
      const loopCall = vi.fn(async () => ({
        text: "",
        toolCalls: [{ id: "l", name: "list_dir", args: { path: "." } }],
      }));
      await runTurn({
        userText: "loop until paused now",
        mode: "auto",
        settings: { projects: { current: dir } },
        ctx: { dataDir: dir },
        callModel: loopCall,
      });
      events = readEvents(dir);
      const paused = events.find((e) => e.kind === "maxSteps");
      expect(paused).toBeTruthy();
      expect(paused.steps).toBe(10);
      expect(paused.maxSteps).toBe(10);
    } finally {
      rm(dir);
    }
  });

  it("logs escalation accept and reject reasons", async () => {
    const dir = tmpDir("evlog-esc");
    const dir2 = tmpDir("evlog-rej");
    try {
      const setup = (dirPath, answer) => {
        for (let i = 0; i < 10; i += 1) {
          fs.writeFileSync(path.join(dirPath, `f${i}.js`), `const v${i} = ${i};\n`, "utf8");
        }
        let calls = 0;
        const callModel = vi.fn(async () => {
          calls += 1;
          // Three identical calls are a real stall signal (not the step limit).
          if (calls <= 3) {
            return {
              text: "",
              toolCalls: [{ id: `r${calls}`, name: "read_file", args: { path: "f0.js" } }],
            };
          }
          return { text: "fixed", toolCalls: [] };
        });
        const askWeb = vi.fn(async () => ({ ok: true, service: "gemini", answer }));
        return runTurn({
          userText: "update the value in f.js right now",
          mode: "auto",
          settings: { projects: { current: dirPath } },
          ctx: { dataDir: dirPath },
          callModel,
          askWeb,
        });
      };

      await setup(dir, "Open f.js and change the value from 1 to 2, then verify with node --check.");
      let events = readEvents(dir);
      const accepted = events.find((e) => e.kind === "escalation" && e.decision === "accept");
      expect(accepted).toBeTruthy();
      expect(accepted.trigger).toBe("identical_repeats");
      expect(accepted.reason).toMatch(/identical/i);

      await setup(dir2, "There is no prior task or context in this session. Please provide the code.");
      events = readEvents(dir2);
      const rejected = events.find((e) => e.kind === "escalation" && e.decision === "reject");
      expect(rejected).toBeTruthy();
      expect(rejected.reason).toMatch(/meta\/no-context/i);

      // Never log API keys if an error carries one.
      appendEvent(dir2, { kind: "error", message: "401 with key super-secret-key-123" });
      expect(fs.readFileSync(path.join(dir2, "events.log"), "utf8")).not.toContain("super-secret-key-123");
    } finally {
      rm(dir);
      rm(dir2);
    }
  });

  it("writes a one-line doctor summary with provider, status, latency, and returned model", async () => {
    const dir = tmpDir("evlog-doc");
    try {
      const good = (withModel) =>
        vi.fn(async ({ messages, tools, onEvent }) => {
          if (withModel) onEvent?.({ tier: "cloud", model: "auto:faster", responseModel: "router-picked-model" });
          const last = messages[messages.length - 1];
          if (Array.isArray(tools) && tools.length) {
            return { text: "", toolCalls: [{ id: "call-1", name: "echo", args: { text: "ping" } }] };
          }
          if (last?.role === "tool") return { text: "ping", toolCalls: [] };
          return { text: "pong", toolCalls: [] };
        });
      const lines = [];
      const res = await runDoctor({
        entries: [LOCAL_ENTRY, CLOUD_ENTRY],
        settings: {},
        dataDir: dir,
        userDataPath: "C:\\Temp\\KetCode",
        createAdapters: ({ provider }) => {
          if (provider === "local") return { callModel: good(false) };
          if (provider === "cloud") return { callModel: good(true) };
          return { askWeb: vi.fn(async () => ({ ok: true, service: "gemini", answer: "pong" })) };
        },
        print: (l) => lines.push(l),
      });
      expect(res.exitCode).toBe(0);
      expect(lines[1]).toContain("router-picked-model");

      const raw = fs.readFileSync(path.join(dir, "events.log"), "utf8").trim().split("\n");
      expect(raw).toHaveLength(1);
      const doc = JSON.parse(raw[0]);
      expect(doc.kind).toBe("doctor");
      expect(doc.ok).toBe(true);
      expect(doc.providers.map((p) => `${p.provider}:${p.status}`)).toEqual([
        "local:PASS",
        "cloud:PASS",
        "web:PASS",
        "image:PASS",
      ]);
      for (const p of doc.providers) expect(typeof p.latencyMs).toBe("number");
      const cloud = doc.providers.find((p) => p.provider === "cloud");
      expect(cloud.model).toBe("router-picked-model");
      expect(JSON.stringify(doc)).not.toContain("super-secret-key-123");
    } finally {
      rm(dir);
    }
  });
});
