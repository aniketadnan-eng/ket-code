import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const {
  buildEscalationBrief,
  validateAdvice,
  detectStall,
  ADVISOR_TAG,
  MAX_ESCALATIONS,
} = require("../../electron/engine/escalation.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

describe("Fix 1: escalation context, validation, and stall signals", () => {
  it("builds a brief with active goal, last 3 user turns, files, tool summaries, stall reason, and one question", () => {
    const brief = buildEscalationBrief({
      history: [
        { role: "user", text: "Old request one" },
        { role: "user", text: "Fix the add function in src/app.js" },
        { role: "assistant", text: "I edited src/app.js." },
        { role: "user", text: "Also check the tests" },
        { role: "assistant", text: "Tests failed." },
      ],
      userText: "so did u do it?",
      filesInspected: ["src/app.js", "test/app.test.js"],
      filesTouched: ["src/app.js"],
      toolResults: [
        { name: "read_file", args: { path: "src/app.js" }, result: { ok: true, content: "x".repeat(500) } },
        { name: "run_command", args: { command: "node --check src/app.js" }, result: { ok: false, error: "SyntaxError: unexpected token" } },
      ],
      stallReason: "3 consecutive tool calls failed.",
    });
    expect(typeof brief.text).toBe("string");
    expect(brief.text).toContain("Fix the add function in src/app.js");
    expect(brief.text).toContain("Also check the tests");
    expect(brief.text).toContain("so did u do it?");
    expect(brief.text).toContain("src/app.js");
    expect(brief.text).toContain("test/app.test.js");
    expect(brief.text).toContain("run_command");
    expect(brief.text).toContain("SyntaxError");
    expect(brief.text).toContain("3 consecutive tool calls failed.");
    expect(brief.text).toMatch(/specific question/i);
    expect(brief.question.trim().endsWith("?")).toBe(true);
    // Only the last 3 user turns are included, not older ones.
    expect(brief.text).not.toContain("Old request one");
  });

  it("validateAdvice rejects empty, error, meta/no-context replies and caps length", () => {
    expect(validateAdvice("").ok).toBe(false);
    expect(validateAdvice("   ").ok).toBe(false);
    expect(validateAdvice("Error: 429 rate limited").ok).toBe(false);
    expect(validateAdvice("There is no prior task or context in this session. Please provide the code.").ok).toBe(false);
    expect(validateAdvice("I have no context about your project, so I cannot help.").ok).toBe(false);
    expect(validateAdvice("I cannot complete or verify this without more information.").ok).toBe(false);
    expect(validateAdvice("It looks like your message came through empty.").ok).toBe(false);

    const good = validateAdvice("Open src/app.js and change `return a - b` to `return a + b`, then run node --check src/app.js.");
    expect(good.ok).toBe(true);
    expect(good.text).toContain("return a + b");

    const huge = validateAdvice("Follow these steps. " + "x".repeat(20000));
    expect(huge.ok).toBe(true);
    expect(huge.text.length).toBeLessThan(5000);
    expect(huge.text).toContain("[truncated]");
  });

  it("detects real stall signals and ignores a normal short follow-up turn", () => {
    expect(detectStall({ toolResults: [{ result: { ok: true } }], steps: 2, maxSteps: 10 }).stalled).toBe(false);
    expect(
      detectStall({
        toolResults: [
          { result: { ok: false, error: "fail 1" } },
          { result: { ok: false, error: "fail 2" } },
          { result: { ok: false, error: "fail 3" } },
        ],
      }).stalled
    ).toBe(true);
    expect(
      detectStall({
        toolResults: [
          { name: "read_file", args: { path: "a.js" }, result: { ok: true } },
          { name: "read_file", args: { path: "a.js" }, result: { ok: true } },
          { name: "read_file", args: { path: "a.js" }, result: { ok: true } },
        ],
      }).stalled
    ).toBe(true);
    expect(detectStall({ emptyReplyCount: 2 }).stalled).toBe(true);
    expect(detectStall({ steps: 9, maxSteps: 10, lastStepHadToolCalls: true }).stalled).toBe(false);
  });

  it("does not escalate a short follow-up when Tier 1 answers normally", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-followup-"));
    const events = [];
    const askWeb = vi.fn();
    const callModel = vi.fn(async () => ({ text: "Yes, the fix is in src/app.js.", toolCalls: [] }));
    try {
      const res = await runTurn({
        userText: "so did u do it?",
        history: [
          { role: "user", text: "Fix the add function in src/app.js" },
          { role: "assistant", text: "I changed src/app.js." },
        ],
        mode: "auto",
        settings: { projects: { current: tmp } },
        callModel,
        askWeb,
        onEvent: (e) => events.push(e),
      });
      expect(askWeb).not.toHaveBeenCalled();
      expect(res.escalated).toBeFalsy();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("escalates on real tool failures with full context, tags advice, and caps at 2 per turn", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-escalate-"));
    // Failing run_command requires approval in ask mode; use fullAccess so the command actually runs.
    let modelCalls = 0;
    const seenMessages = [];
    const callModel = vi.fn(async ({ messages }) => {
      modelCalls += 1;
      seenMessages.push(messages);
      // Keep failing so Tier 1 stops at maxSteps and the escalation cap is exercised.
      return {
        text: "",
        toolCalls: [{ id: `c${modelCalls}`, name: "run_command", args: { command: `node --bad-flag-${modelCalls}` } }],
      };
    });
    const askWeb = vi.fn(async () => ({
      ok: true,
      service: "gemini",
      answer: "Check the failing command in package.json and run the correct test file.",
    }));
    const events = [];
    try {
      const res = await runTurn({
        userText: "Run the checks and fix the failure",
        history: [{ role: "user", text: "Fix the failing build in src/app.js" }],
        mode: "auto",
        fullAccess: true,
        settings: { projects: { current: tmp }, fullAccess: true },
        callModel,
        askWeb,
        onEvent: (e) => events.push(e),
      });
      expect(askWeb.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(askWeb.mock.calls.length).toBe(MAX_ESCALATIONS);
      const sent = askWeb.mock.calls[0][0].question;
      expect(sent).toContain("Fix the failing build in src/app.js");
      expect(sent).toContain("Run the checks and fix the failure");
      expect(sent).toMatch(/consecutive|failed|stall/i);
      expect(events.some((e) => e.tier === "frontier")).toBe(true);

      const tagged = seenMessages.slice(10).some((msgs) =>
        msgs.some((m) => String(m.content || m.text || "").includes(ADVISOR_TAG))
      );
      expect(tagged).toBe(true);
      expect(res.escalated).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects meta/no-context advice, logs it, and injects nothing into Tier 1", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-meta-"));
    let modelCalls = 0;
    const seenMessages = [];
    const callModel = vi.fn(async ({ messages }) => {
      modelCalls += 1;
      seenMessages.push(messages);
      if (modelCalls <= 3) {
        return {
          text: "",
          toolCalls: [{ id: `c${modelCalls}`, name: "run_command", args: { command: `node --bad-${modelCalls}` } }],
        };
      }
      return { text: "done", toolCalls: [] };
    });
    const askWeb = vi.fn(async () => ({
      ok: true,
      service: "gemini",
      answer: "There is no prior task or context in this session. I cannot complete or verify this.",
    }));
    const events = [];
    try {
      const res = await runTurn({
        userText: "Fix the build",
        history: [{ role: "user", text: "Fix the build in src/app.js" }],
        mode: "auto",
        fullAccess: true,
        settings: { projects: { current: tmp }, fullAccess: true },
        callModel,
        askWeb,
        onEvent: (e) => events.push(e),
      });
      expect(askWeb).toHaveBeenCalledTimes(1);
      // No rescue loop was started after the rejected advice.
      expect(modelCalls).toBe(4);
      expect(res.escalated).toBeFalsy();
      expect(events.some((e) => e.stage === "Frontier" && /rejected/i.test(e.note || ""))).toBe(true);
      const injected = seenMessages.some((msgs) =>
        msgs.some((m) => String(m.content || m.text || "").includes("no prior task") || String(m.content || m.text || "").includes(ADVISOR_TAG))
      );
      expect(injected).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
