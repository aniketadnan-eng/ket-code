import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

async function runLimitedTurn(streamedText) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-pause-nl-"));
  const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
  const events = [];
  const callModel = vi.fn(async ({ tools, onTextDelta }) => {
    if (!tools || tools.length === 0) {
      // One final no-tools call at the limit; answer is not streamed here.
      return { text: "Final answer.", toolCalls: [] };
    }
    onTextDelta(streamedText);
    return {
      text: streamedText,
      toolCalls: [{ id: "t1", name: "list_dir", args: { path: "." } }],
    };
  });
  try {
    const res = await runCoreLoop({
      userText: "do work",
      projectDir: tmp,
      gateway: gw,
      callModel,
      maxSteps: 1,
      onEvent: (e) => events.push(e),
    });
    return { res, events, callModel };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe("Task 1: final answer at the step limit", () => {
  it("shows the final no-tools answer instead of a pause banner and emits no done", async () => {
    const { res, events, callModel } = await runLimitedTurn("Working...\n");
    expect(callModel).toHaveBeenCalledTimes(2);
    expect(callModel.mock.calls[1][0].tools).toEqual([]);
    const answerEvent = events.find((e) => typeof e.token === "string" && e.token.includes("Final answer."));
    expect(answerEvent).toBeTruthy();
    expect(answerEvent.token.startsWith("Final answer.")).toBe(true);
    const streamed = events.map((e) => e.token || "").join("");
    expect(streamed).toContain("Working...\nFinal answer.");
    expect(streamed).not.toContain("[Paused:");
    expect(streamed).not.toContain("Working...\n\n\n");
    expect(events.some((e) => e.done === true)).toBe(false);
    expect(res.text).toContain("Final answer.");
  });

  it("keeps a blank line before the final answer when previous text did not end with a newline", async () => {
    const { events } = await runLimitedTurn("Working...");
    const streamed = events.map((e) => e.token || "").join("");
    expect(streamed).toContain("Working...\n\nFinal answer.");
  });
});
