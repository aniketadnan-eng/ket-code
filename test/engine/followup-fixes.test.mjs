import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { detectStall } = require("../../electron/engine/escalation.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

describe("Follow-up A: step limit is not a stall signal", () => {
  it("detectStall ignores steps and maxSteps", () => {
    expect(detectStall({ steps: 9, maxSteps: 10, lastStepHadToolCalls: false }).stalled).toBe(false);
    expect(detectStall({ steps: 9, maxSteps: 10, lastStepHadToolCalls: true }).stalled).toBe(false);
    expect(detectStall({ steps: 10, maxSteps: 10, lastStepHadToolCalls: true, stopped: true }).stalled).toBe(false);
    expect(detectStall({ steps: 5, maxSteps: 10, lastStepHadToolCalls: true }).stalled).toBe(false);
  });

  it("a final-text reply on step maxSteps-1 triggers no escalation", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-final-step-"));
    for (let i = 0; i < 10; i += 1) {
      fs.writeFileSync(path.join(tmp, `f${i}.js`), `const v${i} = ${i};\n`, "utf8");
    }
    let calls = 0;
    const callModel = vi.fn(async () => {
      calls += 1;
      if (calls <= 8) {
        return {
          text: "",
          toolCalls: [{ id: `r${calls}`, name: "read_file", args: { path: `f${calls - 1}.js` } }],
        };
      }
      // Step 9 = maxSteps - 1: final plain-text answer, no tool calls.
      return { text: "All files checked. Nothing else to do.", toolCalls: [] };
    });
    const askWeb = vi.fn(async () => ({ ok: true, service: "gemini", answer: "Do more work please." }));
    try {
      const res = await runTurn({
        userText: "Read the files and report",
        mode: "auto",
        settings: { projects: { current: tmp } },
        callModel,
        askWeb,
      });
      expect(calls).toBe(9);
      expect(askWeb).not.toHaveBeenCalled();
      expect(res.escalated).toBeFalsy();
      expect(res.text).toContain("All files checked");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("a run that hits the step limit with tool calls triggers no escalation and shows a final answer", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-tool-step-"));
    for (let i = 0; i < 20; i += 1) {
      fs.writeFileSync(path.join(tmp, `f${i}.js`), `const v${i} = ${i};\n`, "utf8");
    }
    let calls = 0;
    const callModel = vi.fn(async ({ tools }) => {
      if (!tools || tools.length === 0) {
        return { text: "All files checked in summary.", toolCalls: [] };
      }
      calls += 1;
      return {
        text: "",
        toolCalls: [{ id: `r${calls}`, name: "read_file", args: { path: `f${(calls - 1) % 20}.js` } }],
      };
    });
    const askWeb = vi.fn(async () => ({ ok: true, service: "gemini", answer: "Stop reading and summarize." }));
    try {
      const res = await runTurn({
        userText: "Read the files and report",
        mode: "auto",
        settings: { projects: { current: tmp } },
        callModel,
        askWeb,
      });
      expect(calls).toBe(10);
      expect(callModel).toHaveBeenCalledTimes(11);
      expect(askWeb).not.toHaveBeenCalled();
      expect(res.escalated).toBeFalsy();
      expect(res.text).toContain("All files checked in summary.");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Follow-up B: critic rejection alone does not escalate", () => {
  it("1 critic rejection then an accepted edit gives no escalation", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-critic1-"));
    let calls = 0;
    const callModel = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          text: "",
          toolCalls: [{ id: "w1", name: "write_file", args: { path: "app.js", content: "const = ;" } }],
        };
      }
      return { text: "wrote app.js", toolCalls: [] };
    });
    const askWeb = vi.fn(async () => ({ ok: true, service: "gemini", answer: "Change to: const x = 1;" }));
    try {
      const res = await runTurn({
        userText: "create app.js with const x = 1",
        mode: "auto",
        settings: { projects: { current: tmp } },
        callModel,
        askWeb,
      });
      expect(askWeb).not.toHaveBeenCalled();
      expect(res.escalated).toBeFalsy();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("2 consecutive critic rejections do escalate", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-critic2-"));
    fs.writeFileSync(path.join(tmp, "f0.js"), "const v0 = 0;\n", "utf8");
    // Tier 1: 3 identical reads (a real stall signal) + 1 broken write -> 1st critic rejection.
    // Rescue 1: broken write again -> 2nd consecutive critic rejection -> 2nd escalation.
    // Rescue 2: fixed write.
    let calls = 0;
    const callModel = vi.fn(async () => {
      calls += 1;
      if (calls <= 3) {
        return {
          text: "",
          toolCalls: [{ id: `t${calls}`, name: "read_file", args: { path: "f0.js" } }],
        };
      }
      if (calls === 4 || calls === 7) {
        return {
          text: "",
          toolCalls: [{ id: `w${calls}`, name: "write_file", args: { path: "app.js", content: "const = ;" } }],
        };
      }
      if (calls === 10) {
        return {
          text: "",
          toolCalls: [{ id: "w3", name: "write_file", args: { path: "app.js", content: "const x = 1;" } }],
        };
      }
      return { text: calls >= 11 ? "fixed app.js" : "tried again", toolCalls: [] };
    });
    const askWeb = vi.fn(async () => ({ ok: true, service: "gemini", answer: "Change to: const x = 1;" }));
    try {
      const res = await runTurn({
        userText: "create app.js with const x = 1",
        mode: "auto",
        settings: { projects: { current: tmp } },
        callModel,
        askWeb,
      });
      expect(askWeb).toHaveBeenCalledTimes(2);
      expect(res.escalated).toBe(true);
      expect(fs.readFileSync(path.join(tmp, "app.js"), "utf8")).toBe("const x = 1;");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
