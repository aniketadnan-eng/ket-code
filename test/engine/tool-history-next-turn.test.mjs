import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");
const { buildHistoryFromSession } = require("../../electron/engine/history.cjs");

describe("tool history survives a stopped turn and reaches the next turn", () => {
  it("after Stop following 2 tool calls, the next turn sees both tool receipts", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ket-stop-hist-"));
    try {
      fs.writeFileSync(path.join(ws, "a.txt"), "ALPHA-CONTENT\n");
      fs.writeFileSync(path.join(ws, "b.txt"), "BETA-CONTENT\n");
      const gateway = createToolGateway({ projectDir: ws, mode: "auto", fullAccess: true });
      const ctl = new AbortController();
      let step = 0;
      const callModel = async () => {
        step += 1;
        if (step === 1) return { text: "", toolCalls: [{ id: "t1", name: "read_file", args: { path: "a.txt" } }] };
        if (step === 2) return { text: "", toolCalls: [{ id: "t2", name: "read_file", args: { path: "b.txt" } }] };
        // User pressed Stop while the model was answering step 3.
        ctl.abort();
        const err = new Error("aborted");
        err.aborted = true;
        throw err;
      };

      const stopped = await runCoreLoop({
        userText: "read a.txt and b.txt",
        projectDir: ws,
        gateway,
        callModel,
        maxSteps: 6,
        signal: ctl.signal,
      });
      expect(stopped.aborted).toBe(true);
      expect(stopped.toolResults).toHaveLength(2);
      expect(stopped.toolHistory.length).toBeGreaterThan(0);

      // Persist the stopped session message, then rebuild history the way the app does.
      const history = buildHistoryFromSession(
        [
          { r: "u", text: "read a.txt and b.txt" },
          { r: "b", text: stopped.text || "Stopped.", toolHistory: stopped.toolHistory },
        ],
        { includeToolMessages: true }
      );
      const toolMsgs = history.filter((m) => m.role === "tool");
      const callMsgs = history.filter((m) => m.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length > 0);
      expect(toolMsgs).toHaveLength(2); // receipts for both reads
      expect(callMsgs).toHaveLength(2); // matching assistant tool-call messages

      // Next turn: the model must receive the earlier tool receipts.
      const seen = [];
      let nextStep = 0;
      const nextModel = async ({ messages }) => {
        seen.push(...(messages || []));
        nextStep += 1;
        if (nextStep === 1) return { text: "You read a.txt and b.txt.", toolCalls: [] };
        return { text: "done", toolCalls: [] };
      };
      const next = await runCoreLoop({
        userText: "what did you read?",
        history,
        projectDir: ws,
        gateway,
        callModel: nextModel,
        maxSteps: 2,
      });
      expect(next.ok).toBe(true);
      const flat = JSON.stringify(seen);
      expect(flat).toContain("ALPHA-CONTENT");
      expect(flat).toContain("BETA-CONTENT");
      expect(seen.some((m) => m.role === "tool")).toBe(true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
