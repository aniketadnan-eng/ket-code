import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildHistoryFromSession, toolHistoryFromProgress } = require("../../electron/engine/history.cjs");
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

describe("tool history persistence & partial error recovery", () => {
  it("rebuilds tool receipt from compact progress entries when toolHistory is absent", () => {
    const progress = [
      { id: "p1", name: "read_file", verb: "Read", target: "src/a.js", detail: "10 lines", failed: false },
      { id: "p2", name: "edit_file", verb: "Edited", target: "src/a.js", detail: "+1 -1", failed: false },
    ];
    const rebuilt = toolHistoryFromProgress(progress);
    expect(rebuilt).toHaveLength(3);
    expect(rebuilt[0].role).toBe("assistant");
    expect(rebuilt[0].toolCalls.map((c) => c.name)).toEqual(["read_file", "edit_file"]);
    expect(rebuilt[1].role).toBe("tool");
    expect(rebuilt[1].content).toContain("reconstructedFromProgress");
    expect(rebuilt[2].content).toContain("src/a.js");

    const history = buildHistoryFromSession(
      [
        { r: "u", text: "fix a.js" },
        { r: "b", text: "Stopped.", progress },
      ],
      { includeToolMessages: true }
    );
    expect(history.some((m) => m.role === "tool" && String(m.content).includes("src/a.js"))).toBe(true);
  });

  it("attaches partial toolResults and toolHistory when model call throws mid-turn", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ket-partial-"));
    try {
      fs.writeFileSync(path.join(ws, "a.txt"), "one\n");
      fs.writeFileSync(path.join(ws, "b.txt"), "two\n");
      const gateway = createToolGateway({ projectDir: ws, mode: "auto", fullAccess: true });
      let step = 0;
      const callModel = async () => {
        step += 1;
        if (step === 1) return { text: "", toolCalls: [{ id: "t1", name: "read_file", args: { path: "a.txt" } }] };
        if (step === 2) return { text: "", toolCalls: [{ id: "t2", name: "read_file", args: { path: "b.txt" } }] };
        throw new Error("mid-turn boom");
      };
      let caught = null;
      try {
        await runCoreLoop({ userText: "read a and b", projectDir: ws, gateway, callModel, maxSteps: 5 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      expect(caught.toolResults).toHaveLength(2);
      expect(caught.toolHistory.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
