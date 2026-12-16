import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

describe("Fix 5: prose separation across tool steps", () => {
  it("inserts a paragraph break between text before and after a tool call", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-sep-"));
    const gw = createToolGateway({ projectDir: tmp, mode: "ask" });
    const events = [];
    let step = 0;
    const callModel = vi.fn(async ({ onTextDelta }) => {
      step += 1;
      if (step === 1) {
        onTextDelta("Checking tests.");
        return {
          text: "Checking tests.",
          toolCalls: [{ id: "g1", name: "list_dir", args: { path: "." } }],
        };
      }
      onTextDelta("All done.");
      return { text: "All done.", toolCalls: [] };
    });
    try {
      await runCoreLoop({
        userText: "check",
        projectDir: tmp,
        gateway: gw,
        callModel,
        onEvent: (e) => events.push(e),
      });
      const streamed = events.map((e) => e.token || "").join("");
      expect(streamed).toContain("Checking tests.\n\nAll done.");
      expect(streamed).not.toContain("tests.All");
      // Each text delta is still emitted once (no per-step dedup regression).
      expect(streamed.split("Checking tests.").length - 1).toBe(1);
      expect(streamed.split("All done.").length - 1).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not add a break when the previous text already ended with a newline", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-sep-nl-"));
    const gw = createToolGateway({ projectDir: tmp, mode: "ask" });
    const events = [];
    let step = 0;
    const callModel = vi.fn(async ({ onTextDelta }) => {
      step += 1;
      if (step === 1) {
        onTextDelta("Checking tests.\n");
        return {
          text: "Checking tests.\n",
          toolCalls: [{ id: "g1", name: "list_dir", args: { path: "." } }],
        };
      }
      onTextDelta("All done.");
      return { text: "All done.", toolCalls: [] };
    });
    try {
      await runCoreLoop({
        userText: "check",
        projectDir: tmp,
        gateway: gw,
        callModel,
        onEvent: (e) => events.push(e),
      });
      const streamed = events.map((e) => e.token || "").join("");
      expect(streamed).toContain("Checking tests.\nAll done.");
      expect(streamed).not.toContain("Checking tests.\n\nAll done.");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps dedup when the final step text is not streamed via deltas", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-sep-dedup-"));
    const gw = createToolGateway({ projectDir: tmp, mode: "ask" });
    const events = [];
    let step = 0;
    const callModel = vi.fn(async ({ onTextDelta }) => {
      step += 1;
      if (step === 1) {
        onTextDelta("Checking tests.");
        return {
          text: "Checking tests.",
          toolCalls: [{ id: "g1", name: "list_dir", args: { path: "." } }],
        };
      }
      // No onTextDelta this step; core-loop emits the final text itself.
      return { text: "All done.", toolCalls: [] };
    });
    try {
      await runCoreLoop({
        userText: "check",
        projectDir: tmp,
        gateway: gw,
        callModel,
        onEvent: (e) => events.push(e),
      });
      const streamed = events.map((e) => e.token || "").join("");
      expect(streamed).toContain("Checking tests.\n\nAll done.");
      expect(streamed.split("Checking tests.").length - 1).toBe(1);
      expect(streamed.split("All done.").length - 1).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
