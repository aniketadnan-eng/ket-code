import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
const { detectStall } = require("../../electron/engine/escalation.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

const textOf = (m) => String(m?.content ?? m?.text ?? "");

function makeTmpFiles(count) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-step-limit-"));
  for (let i = 0; i < count; i += 1) {
    fs.writeFileSync(path.join(tmp, `f${i}.js`), `const v${i} = ${i};\n`, "utf8");
  }
  return tmp;
}

describe("Task 1: step limit with early warning and final answer", () => {
  it("warns the model a few steps before the limit, once, inside the last tool result", async () => {
    const tmp = makeTmpFiles(4);
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    const calls = [];
    const events = [];
    const callModel = vi.fn(async ({ messages, tools }) => {
      calls.push({ messages: messages.map((m) => ({ role: m.role, content: textOf(m) })), tools: tools || [] });
      if (!tools || tools.length === 0) return { text: "Final answer.", toolCalls: [] };
      const n = calls.filter((c) => c.tools.length > 0).length;
      return {
        text: "",
        toolCalls: [{ id: `c${n}`, name: "list_dir", args: { path: "." } }],
      };
    });
    try {
      const res = await runCoreLoop({
        userText: "look around",
        projectDir: tmp,
        gateway: gw,
        callModel,
        maxSteps: 4,
        onEvent: (e) => events.push(e),
      });
      expect(res.stopped).toBe(true);
      // Call 1 and 2 have no warning yet. Call 3 (2 steps left) has it.
      const warned = (c) => c.messages.some((m) => /step budget/i.test(m.content));
      expect(warned(calls[0])).toBe(false);
      expect(warned(calls[1])).toBe(false);
      expect(warned(calls[2])).toBe(true);
      // One-shot: the warning text appears in exactly one message, and it is a tool result.
      const withNotice = calls[2].messages.filter((m) => /step budget/i.test(m.content));
      expect(withNotice.length).toBe(1);
      expect(withNotice[0].role).toBe("tool");
      // No extra synthetic user rows were added for the warning.
      expect(calls[2].messages.filter((m) => m.role === "user").length).toBe(1);
      expect(events.some((e) => e.stage === "Step budget")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("makes exactly one no-tools call at the limit, shows the answer, and emits no done", async () => {
    const tmp = makeTmpFiles(3);
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    const events = [];
    let toolSteps = 0;
    const callModel = vi.fn(async ({ messages, tools, onTextDelta }) => {
      if (!tools || tools.length === 0) {
        const last = messages[messages.length - 1];
        expect(last.role).toBe("user");
        expect(textOf(last)).toMatch(/step limit/i);
        onTextDelta("Here is the final answer.");
        return { text: "Here is the final answer.", toolCalls: [] };
      }
      toolSteps += 1;
      return {
        text: "",
        toolCalls: [{ id: `c${toolSteps}`, name: "list_dir", args: { path: "." } }],
      };
    });
    try {
      const res = await runCoreLoop({
        userText: "loop forever",
        projectDir: tmp,
        gateway: gw,
        callModel,
        maxSteps: 2,
        onEvent: (e) => events.push(e),
      });
      expect(toolSteps).toBe(2);
      expect(callModel).toHaveBeenCalledTimes(3);
      expect(res.steps).toBe(2);
      expect(res.stopped).toBe(true);
      expect(res.text).toBe("Here is the final answer.");
      const streamed = events.map((e) => e.token || "").join("");
      expect(streamed).toContain("Here is the final answer.");
      expect(streamed.split("Here is the final answer.").length - 1).toBe(1);
      expect(streamed).not.toContain("[Paused:");
      expect(events.some((e) => e.done === true)).toBe(false);
      expect(events.some((e) => e.stage === "Step limit")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uses a clear fallback answer when the final no-tools call returns nothing", async () => {
    const tmp = makeTmpFiles(2);
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    const events = [];
    const callModel = vi.fn(async ({ tools }) => {
      if (!tools || tools.length === 0) return { text: "", toolCalls: [] };
      return {
        text: "",
        toolCalls: [{ id: `c${Math.random()}`, name: "list_dir", args: { path: "." } }],
      };
    });
    try {
      const res = await runCoreLoop({
        userText: "loop",
        projectDir: tmp,
        gateway: gw,
        callModel,
        maxSteps: 1,
        onEvent: (e) => events.push(e),
      });
      expect(res.stopped).toBe(true);
      expect(res.text).toMatch(/step limit/i);
      const streamed = events.map((e) => e.token || "").join("");
      expect(streamed).toMatch(/step limit/i);
      expect(events.some((e) => e.done === true)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detectStall ignores the step count and does not treat the limit as a stall", () => {
    expect(detectStall({ steps: 9, maxSteps: 10, lastStepHadToolCalls: true }).stalled).toBe(false);
    expect(
      detectStall({ steps: 10, maxSteps: 10, lastStepHadToolCalls: true, stopped: true }).stalled
    ).toBe(false);
    expect(detectStall({ steps: 5, maxSteps: 10, lastStepHadToolCalls: false }).stalled).toBe(false);
  });

  it("runTurn at the step limit shows the final answer, skips web consult, and emits done once at the end", async () => {
    const tmp = makeTmpFiles(12);
    const events = [];
    let toolCalls = 0;
    const callModel = vi.fn(async ({ tools }) => {
      if (!tools || tools.length === 0) {
        return { text: "Final report from the files.", toolCalls: [] };
      }
      toolCalls += 1;
      return {
        text: "",
        toolCalls: [{ id: `r${toolCalls}`, name: "read_file", args: { path: `f${(toolCalls - 1) % 12}.js` } }],
      };
    });
    const askWeb = vi.fn(async () => ({ ok: true, service: "gemini", answer: "Do more work." }));
    try {
      const res = await runTurn({
        userText: "Read the files and report what they do",
        mode: "auto",
        settings: { projects: { current: tmp } },
        callModel,
        askWeb,
        onEvent: (e) => events.push(e),
      });
      expect(toolCalls).toBe(10);
      expect(callModel).toHaveBeenCalledTimes(11);
      expect(askWeb).not.toHaveBeenCalled();
      expect(res.escalated).toBeFalsy();
      expect(res.text).toContain("Final report from the files.");
      const doneEvents = events.filter((e) => e.done === true);
      expect(doneEvents.length).toBe(1);
      const answerIdx = events.findIndex((e) => typeof e.token === "string" && e.token.includes("Final report from the files."));
      expect(answerIdx).toBeGreaterThanOrEqual(0);
      const doneIdx = events.findIndex((e) => e.done === true);
      expect(doneIdx).toBeGreaterThan(answerIdx);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
