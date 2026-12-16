import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { compactOlderMessages } = require("../../electron/engine/context.cjs");
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

describe("Fix 2: compaction and maxSteps", () => {
  it("keeps the 8 newest tool results (or 32k chars, whichever is larger) intact", () => {
    // 12 big tool results (4k each = 48k): only the newest 8 survive verbatim.
    const big = "x".repeat(4000);
    const msgs = Array.from({ length: 12 }, (_, i) => ({
      role: "assistant",
      toolCalls: [{ id: `r${i}`, name: "read_file", args: { path: `src/f${i}.js` } }],
    })).flatMap((assistantMsg, i) => [
      assistantMsg,
      { role: "tool", name: "read_file", toolCallId: `r${i}`, content: `${i}:${big}` },
    ]);
    const compacted = compactOlderMessages(msgs);
    const toolAt = (i) => compacted[1 + i * 2];
    for (let i = 4; i < 12; i += 1) {
      expect(toolAt(i).content).toBe(`${i}:${big}`);
    }
    for (let i = 0; i < 4; i += 1) {
      const stub = toolAt(i).content;
      expect(stub).toContain("compacted; re-read only if needed");
      expect(stub).toContain(`src/f${i}.js`);
      expect(stub).toContain("4002"); // size in chars (prefix + content)
    }

    // 12 small results total under 32k: all kept because 32k is larger than 8 results.
    const smallMsgs = Array.from({ length: 12 }, (_, i) => ({
      role: "tool",
      name: "read_file",
      content: `${i}:${"y".repeat(500)}`,
    }));
    const smallCompacted = compactOlderMessages(smallMsgs);
    expect(smallCompacted.every((m) => !String(m.content).includes("[compacted"))).toBe(true);
  });

  it("pins the latest read_file of a file read then edited in the same turn (normalized path)", () => {
    const big = "x".repeat(4000);
    const msgs = [
      { role: "assistant", toolCalls: [{ id: "r-app", name: "read_file", args: { path: "src\\app.js" } }] },
      { role: "tool", name: "read_file", toolCallId: "r-app", content: `APP:${big}` },
      { role: "assistant", toolCalls: [{ id: "e-app", name: "edit_file", args: { path: "src/app.js" } }] },
    ];
    for (let i = 0; i < 20; i += 1) {
      msgs.push({ role: "assistant", toolCalls: [{ id: `r${i}`, name: "read_file", args: { path: `other/f${i}.js` } }] });
      msgs.push({ role: "tool", name: "read_file", toolCallId: `r${i}`, content: `f${i}:${big}` });
    }
    const compacted = compactOlderMessages(msgs);
    // The pinned read of src/app.js is far older than the retained 8/32k window, yet must survive.
    expect(compacted[1].content).toBe(`APP:${big}`);
    // The oldest unpinned result is compacted.
    expect(compacted[4].content).toContain("compacted; re-read only if needed");
  });

  it("adds a nudge when the same path is read 3+ times without an edit, and resets after an edit", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-readguard-"));
    fs.writeFileSync(path.join(tmp, "a.js"), "const a = 1;\n", "utf8");
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    let step = 0;
    const callModel = vi.fn(async () => {
      step += 1;
      if (step <= 3) {
        return {
          text: "",
          toolCalls: [{ id: `r${step}`, name: "read_file", args: { path: "a.js", start_line: 1, end_line: step } }],
        };
      }
      return { text: "done", toolCalls: [] };
    });
    try {
      const res = await runCoreLoop({ userText: "read a.js", projectDir: tmp, gateway: gw, callModel });
      expect(res.toolResults.length).toBe(3);
      expect(res.toolResults[2].result.nudge).toMatch(/read .*a\.js.* 3 times/i);
      expect(res.toolResults[2].result.content).toContain("[nudge:");
      expect(res.toolResults[0].result.nudge).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // Edit resets the counter so the next read is not nudged.
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "ket-readguard2-"));
    fs.writeFileSync(path.join(tmp2, "b.js"), "const b = 1;\n", "utf8");
    const gw2 = createToolGateway({ projectDir: tmp2, mode: "auto" });
    let s2 = 0;
    const callModel2 = vi.fn(async () => {
      s2 += 1;
      if (s2 === 1 || s2 === 2) {
        return { text: "", toolCalls: [{ id: `r${s2}`, name: "read_file", args: { path: "b.js", start_line: 1, end_line: s2 } }] };
      }
      if (s2 === 3) {
        return {
          text: "",
          toolCalls: [{ id: "e1", name: "edit_file", args: { path: "b.js", old_string: "const b = 1;", new_string: "const b = 2;" } }],
        };
      }
      if (s2 === 4) {
        return { text: "", toolCalls: [{ id: "r4", name: "read_file", args: { path: "b.js" } }] };
      }
      return { text: "done", toolCalls: [] };
    });
    try {
      const res2 = await runCoreLoop({ userText: "edit b.js", projectDir: tmp2, gateway: gw2, callModel: callModel2 });
      expect(res2.toolResults[3].result.nudge).toBeUndefined();
      expect(res2.toolResults[3].result.content).toBe("const b = 2;\n");
    } finally {
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
  });

  it("asks for one final no-tools answer at maxSteps and emits no done", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-maxsteps-"));
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    const events = [];
    let calls = 0;
    const callModel = vi.fn(async () => {
      calls += 1;
      return { text: "", toolCalls: [{ id: `c${calls}`, name: "list_dir", args: { path: "." } }] };
    });
    try {
      const res = await runCoreLoop({
        userText: "loop",
        projectDir: tmp,
        gateway: gw,
        callModel,
        maxSteps: 3,
        onEvent: (e) => events.push(e),
      });
      expect(res.stopped).toBe(true);
      expect(res.steps).toBe(3);
      expect(callModel).toHaveBeenCalledTimes(4);
      expect(callModel.mock.calls[3][0].tools).toEqual([]);
      expect(events.some((e) => e.stage === "Step limit")).toBe(true);
      expect(events.some((e) => typeof e.token === "string" && e.token.includes("reached the step limit"))).toBe(true);
      expect(events.some((e) => e.done === true)).toBe(false);
      expect(res.text).toContain("reached the step limit");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
