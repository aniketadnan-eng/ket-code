import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

async function runPausedTurn(streamedText) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-pause-nl-"));
  const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
  const events = [];
  const callModel = vi.fn(async ({ onTextDelta }) => {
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
    return { res, events };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe("Task 1: pause message newline prefix", () => {
  it("does not add a leading blank line when previous text already ended with a newline", async () => {
    const { res, events } = await runPausedTurn("Working...\n");
    const pauseEvent = events.find((e) => typeof e.token === "string" && e.token.includes("reached step limit"));
    expect(pauseEvent).toBeTruthy();
    expect(pauseEvent.token.startsWith("[Paused:")).toBe(true);
    expect(pauseEvent.token).not.toMatch(/^\n/);
    const streamed = events.map((e) => e.token || "").join("");
    expect(streamed).toContain("Working...\n[Paused: reached step limit");
    expect(streamed).not.toContain("Working...\n\n\n");
    expect(res.text).toContain("[Paused: reached step limit");
  });

  it("keeps the leading blank line when previous text did not end with a newline", async () => {
    const { events } = await runPausedTurn("Working...");
    const pauseEvent = events.find((e) => typeof e.token === "string" && e.token.includes("reached step limit"));
    expect(pauseEvent.token.startsWith("\n\n[Paused:")).toBe(true);
  });
});
