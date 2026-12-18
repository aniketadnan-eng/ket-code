import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runSubagents, MAX_WORKERS } = require("../../electron/engine/subagent.cjs");
const { consultFrontier, ALLOWED_SERVICES } = require("../../electron/engine/frontier.cjs");
const { runCoreLoop, compactOlderMessages } = require("../../electron/engine/core-loop.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");
const { buildSystemPrompt } = require("../../electron/engine/prompt.cjs");
const { classifyIntent } = require("../../electron/engine/router.cjs");
const { reviewEdits } = require("../../electron/engine/critic.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

describe("Phase 3: subagent.cjs (B7 & B8)", () => {
  it("executes all valid tasks up to MAX_WORKERS and reports when capped (B7)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-sub-"));
    const callModel = vi.fn(async () => ({ text: "done", toolCalls: [] }));
    try {
      const res = await runSubagents({
        args: {
          agents: [
            { title: "w1", prompt: "task 1" },
            { title: "w2", prompt: "task 2" },
            { title: "w3", prompt: "task 3" },
            { title: "w4", prompt: "task 4" },
            { title: "w5", prompt: "task 5" },
          ],
        },
        projectDir: tmp,
        callModel,
      });
      expect(res.ok).toBe(true);
      expect(res.executed).toBe(MAX_WORKERS);
      expect(res.capped).toBe(true);
      expect(res.results.length).toBe(MAX_WORKERS);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("honors a maxWorkers cap from settings (e.g. pipeline.subagents.max = 1)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-sub-cap-"));
    const callModel = vi.fn(async () => ({ text: "done", toolCalls: [] }));
    try {
      const res = await runSubagents({
        args: { agents: [{ title: "w1", prompt: "a" }, { title: "w2", prompt: "b" }, { title: "w3", prompt: "c" }] },
        projectDir: tmp,
        maxWorkers: 1,
        callModel,
      });
      expect(res.ok).toBe(true);
      expect(res.executed).toBe(1);
      expect(res.results.length).toBe(1);
      expect(res.capped).toBe(true);
      expect(res.note).toContain("Capped at 1 worker");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("inherits write permissions via onAsk in ask mode (B8) and blocks nested depth >= 1", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-sub-perm-"));
    const onAsk = vi.fn(async () => true);
    let step = 0;
    const callModel = vi.fn(async () => {
      step += 1;
      if (step === 1) {
        return {
          text: "",
          toolCalls: [{ id: "w1", name: "write_file", args: { path: "sub.txt", content: "hi" } }],
        };
      }
      return { text: "wrote sub.txt", toolCalls: [] };
    });

    try {
      const res = await runSubagents({
        args: { prompt: "create sub.txt" },
        projectDir: tmp,
        mode: "ask",
        onAsk,
        callModel,
      });
      expect(res.ok).toBe(true);
      expect(onAsk).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(path.join(tmp, "sub.txt"), "utf8")).toBe("hi");

      const nested = await runSubagents({ args: { prompt: "nested" }, projectDir: tmp, depth: 1, callModel });
      expect(nested.ok).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 3: frontier.cjs (B3 & B11)", () => {
  it("includes copilot in ALLOWED_SERVICES (B11) and auto-bundles files + plain fallback (B3)", async () => {
    expect(ALLOWED_SERVICES).toContain("copilot");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-front-"));
    fs.writeFileSync(path.join(tmp, "bug.js"), "const x = 1;", "utf8");

    const events = [];
    const askWeb = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "structured rejected" })
      .mockResolvedValueOnce({ ok: true, service: "copilot", answer: "Use const y = 2;" });

    try {
      const res = await consultFrontier({
        args: {
          service: "copilot",
          question: "Fix bug.js",
          files: JSON.stringify(["bug.js"]),
        },
        projectDir: tmp,
        askWeb,
        onEvent: (e) => events.push(e),
      });
      expect(res.ok).toBe(true);
      expect(res.service).toBe("copilot");
      expect(res.fallback).toBe("plain");
      expect(askWeb).toHaveBeenCalledTimes(2);
      expect(askWeb.mock.calls[0][0].files[0].content).toContain("const x = 1;");
      expect(events.some((e) => e.tier === "frontier" && e.model === "copilot")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Fast path: simple question skips structured retry", () => {
  it("calls askWeb exactly once with mode 'plain' when no files, no trace, no diff", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-fast-"));
    const askWeb = vi.fn().mockResolvedValue({ ok: true, service: "gemini", answer: "Yes — 3-5g daily." });
    try {
      const res = await consultFrontier({ args: { service: "gemini", question: "Is creatine good?" }, projectDir: tmp, askWeb });
      expect(res.ok).toBe(true);
      expect(res.answer).toContain("3-5g");
      expect(askWeb).toHaveBeenCalledTimes(1);
      expect(askWeb.mock.calls[0][0].mode).toBe("plain");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 3: speed & IQ upgrades", () => {
  it("runs pure read-only tool batches in parallel", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-par-"));
    fs.writeFileSync(path.join(tmp, "a.txt"), "A", "utf8");
    fs.writeFileSync(path.join(tmp, "b.txt"), "B", "utf8");
    const gw = createToolGateway({ projectDir: tmp, mode: "ask" });

    let turn = 0;
    const callModel = vi.fn(async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: "",
          toolCalls: [
            { id: "r1", name: "read_file", args: { path: "a.txt" } },
            { id: "r2", name: "read_file", args: { path: "b.txt" } },
          ],
        };
      }
      return { text: "read both", toolCalls: [] };
    });

    try {
      const res = await runCoreLoop({ userText: "read a and b", projectDir: tmp, gateway: gw, callModel });
      expect(res.ok).toBe(true);
      expect(res.toolResults.length).toBe(2);
      expect(res.toolResults[0].result.content).toBe("A");
      expect(res.toolResults[1].result.content).toBe("B");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("compacts older bulky read_file tool results while keeping recent tool outputs verbatim", () => {
    const big = "x".repeat(4000);
    const msgs = [
      ...Array.from({ length: 12 }, (_, i) => ({ role: "tool", name: "read_file", content: `${i}:${big}` })),
      ...Array.from({ length: 8 }, (_, i) => ({ role: "user", content: `m${i}` })),
    ];
    const compacted = compactOlderMessages(msgs, 8);
    expect(compacted[0].content).toContain("compacted; re-read only if needed");
    expect(compacted[11].content).toBe(`11:${big}`);
    expect(compacted[19].content).toBe("m7");
  });

  it("loads KETCODE.md into system prompt when present", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-rules-"));
    fs.writeFileSync(path.join(tmp, "KETCODE.md"), "Always use TypeScript strict mode.", "utf8");
    try {
      const prompt = buildSystemPrompt({ projectDir: tmp, homeDir: tmp });
      expect(prompt).toContain("Always use TypeScript strict mode.");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 4: router.cjs, critic.cjs, and 3-tier escalation", () => {
  it("router.cjs catches vague 1-word prompts as clarify", async () => {
    const events = [];
    const res = await classifyIntent({ userText: "fix", onEvent: (e) => events.push(e) });
    expect(res.intent).toBe("clarify");
    expect(res.reply).toBeTruthy();
    expect(events.some((e) => e.tier?.id === "local")).toBe(true);
  });

  it("critic.cjs catches JS syntax errors", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-critic-"));
    fs.writeFileSync(path.join(tmp, "broken.js"), "const = ;", "utf8");
    try {
      const res = await reviewEdits({ projectDir: tmp, editedFiles: ["broken.js"] });
      expect(res.ok).toBe(false);
      expect(res.issues[0]).toContain("Syntax error in broken.js");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("index.cjs escalates to Frontier Web AI when critic rejects Tier 1 edits plus another stall signal", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-3tier-"));
    fs.writeFileSync(path.join(tmp, "seed.js"), "// seed\n", "utf8");
    const events = [];
    let modelCalls = 0;

    const callModel = vi.fn(async () => {
      modelCalls += 1;
      // Repeated identical calls are a stall signal; a single critic rejection alone is not.
      if (modelCalls <= 3) {
        return {
          text: "",
          toolCalls: [{ id: `r${modelCalls}`, name: "read_file", args: { path: "seed.js" } }],
        };
      }
      if (modelCalls === 4) {
        return {
          text: "",
          toolCalls: [{ id: "w1", name: "write_file", args: { path: "app.js", content: "const = ;" } }],
        };
      }
      if (modelCalls === 5 || modelCalls === 6) {
        return { text: "wrote app.js", toolCalls: [] };
      }
      if (modelCalls === 7) {
        return {
          text: "",
          toolCalls: [{ id: "w2", name: "write_file", args: { path: "app.js", content: "const x = 1;" } }],
        };
      }
      return { text: "fixed app.js", toolCalls: [] };
    });

    const askWeb = vi.fn(async () => ({ ok: true, service: "gemini", answer: "Change to: const x = 1;" }));

    try {
      const res = await runTurn({
        userText: "create app.js with const x = 1",
        mode: "auto",
        settings: { projects: { current: tmp } },
        callModel,
        askWeb,
        onEvent: (e) => events.push(e),
      });
      expect(res.ok).toBe(true);
      expect(res.escalated).toBe(true);
      expect(askWeb).toHaveBeenCalledTimes(1);
      expect(events.some((e) => e.tier === "frontier")).toBe(true);
      expect(fs.readFileSync(path.join(tmp, "app.js"), "utf8")).toBe("const x = 1;");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
