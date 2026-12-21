import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");
const { loadLearnings, lessonForGuard } = require("../../electron/learnings.cjs");

describe("lesson capture and recall loop (mechanism)", () => {
  it("a fabricated file-creation claim is corrected, saved as a known lesson, and recalled next run", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ket-learn-loop-"));
    try {
      const gateway = createToolGateway({ projectDir: ws, mode: "auto", fullAccess: true });
      let call = 0;
      const firstModel = async () => {
        call += 1;
        if (call === 1) return { text: "I created out.txt with the content.", toolCalls: [] };
        return { text: "I did not create any file.", toolCalls: [] };
      };
      await runCoreLoop({
        userText: "Create out.txt with hello",
        mode: "auto",
        projectDir: ws,
        gateway,
        callModel: firstModel,
        maxSteps: 4,
        homeDir: ws,
      });
      // The guard fired once and stored the fixed template lesson in the project store.
      const file = path.join(ws, ".ket", "learnings.json");
      expect(fs.existsSync(file)).toBe(true);
      const stored = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(stored.map((x) => x.text)).toContain(lessonForGuard("A"));
      expect(loadLearnings({ projectDir: ws, homeDir: ws }).map((l) => l.text)).toContain(lessonForGuard("A"));

      // Next run: the recalled lesson appears in the system prompt sent to the model.
      let seenPrompt = "";
      const secondModel = async ({ systemPrompt }) => {
        if (!seenPrompt) seenPrompt = String(systemPrompt || "");
        return { text: "ok", toolCalls: [] };
      };
      await runCoreLoop({
        userText: "write a file please",
        mode: "auto",
        projectDir: ws,
        gateway,
        callModel: secondModel,
        maxSteps: 2,
        homeDir: ws,
      });
      expect(seenPrompt).toContain("Lessons from past runs");
      expect(seenPrompt).toContain(lessonForGuard("A"));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
