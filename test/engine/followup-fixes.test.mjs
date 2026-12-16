import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { detectStall } = require("../../electron/engine/escalation.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

describe("Follow-up A: nearing maxSteps only counts tool-call steps as a stall", () => {
  it("detectStall requires lastStepHadToolCalls for the nearing-maxSteps signal", () => {
    expect(detectStall({ steps: 9, maxSteps: 10, lastStepHadToolCalls: false }).stalled).toBe(false);
    expect(detectStall({ steps: 9, maxSteps: 10, lastStepHadToolCalls: true }).stalled).toBe(true);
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

  it("a tool-call step on maxSteps-1 does trigger escalation", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-tool-step-"));
    for (let i = 0; i < 20; i += 1) {
      fs.writeFileSync(path.join(tmp, `f${i}.js`), `const v${i} = ${i};\n`, "utf8");
    }
    let calls = 0;
    const callModel = vi.fn(async () => {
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
      expect(askWeb.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(res.escalated).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
