import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

describe("finish_reason=length recovery", () => {
  it("continues plain text once and returns the combined answer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-length-"));
    const gateway = createToolGateway({ projectDir: dir, mode: "ask" });
    const callModel = vi.fn()
      .mockResolvedValueOnce({ text: "First half", finishReason: "length", toolCalls: [] })
      .mockResolvedValueOnce({ text: " second half", finishReason: "stop", toolCalls: [] });
    try {
      const result = await runCoreLoop({ userText: "answer", projectDir: dir, gateway, callModel, maxSteps: 3 });
      expect(result.text).toBe("First half second half");
      expect(result.truncated).toBe(false);
      expect(callModel).toHaveBeenCalledTimes(2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not retry a cut-off tool-call response", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-length-"));
    const gateway = createToolGateway({ projectDir: dir, mode: "ask" });
    const callModel = vi.fn().mockResolvedValue({ text: "", finishReason: "length", toolCalls: [{ id: "partial", name: "write_file", args: { path: "unsafe.txt", content: "x" } }] });
    try {
      const result = await runCoreLoop({ userText: "answer", projectDir: dir, gateway, callModel, maxSteps: 3 });
      expect(callModel).toHaveBeenCalledTimes(1);
      expect(result.truncated).toBe(true);
      expect(fs.existsSync(path.join(dir, "unsafe.txt"))).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
