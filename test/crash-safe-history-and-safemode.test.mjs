import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { SafeState } = require("../electron/safestate.cjs");
const { runCoreLoop } = require("../electron/engine/core-loop.cjs");

describe("Items 5 & 6: Crash-Safe Mid-Turn History + Repeated-Crash Safe Mode", () => {
  it("SafeState enters Safe Mode after 3 consecutive startup crashes without markReady()", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-safestate-"));
    try {
      const s1 = new SafeState(dir);
      expect(s1.noteStartup().safeMode).toBe(false);

      const s2 = new SafeState(dir);
      expect(s2.noteStartup().safeMode).toBe(false);

      const s3 = new SafeState(dir);
      const r3 = s3.noteStartup();
      expect(r3.safeMode).toBe(true);
      expect(r3.crashes).toBeGreaterThanOrEqual(3);

      // markReady resets crash count
      s3.markReady();
      const s4 = new SafeState(dir);
      expect(s4.noteStartup().safeMode).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runCoreLoop emits tool done events after each completed tool step for mid-turn persistence", async () => {
    const flushedSteps = [];
    let step = 0;
    const callModel = vi.fn(async () => {
      step += 1;
      if (step === 1) {
        return {
          text: "",
          toolCalls: [{ id: "tc1", name: "list_dir", args: { path: "." } }],
        };
      }
      if (step === 2) {
        throw new Error("Simulated mid-turn crash on step 2");
      }
      return { text: "done", toolCalls: [] };
    });

    const gateway = {
      tools: () => [{ name: "list_dir", description: "list", inputSchema: { type: "object", properties: {} } }],
      execute: vi.fn(async () => ({ ok: true, entries: ["a.js"] })),
    };

    await expect(
      runCoreLoop({
        userText: "List dir then crash",
        mode: "code",
        projectDir: process.cwd(),
        gateway,
        callModel,
        onEvent: (e) => {
          if (e.tool && e.tool.state === "done") {
            flushedSteps.push(e.tool);
          }
        },
      })
    ).rejects.toThrow("Simulated mid-turn crash on step 2");

    expect(flushedSteps.length).toBe(1);
    expect(flushedSteps[0].name).toBe("list_dir");
  });
});
