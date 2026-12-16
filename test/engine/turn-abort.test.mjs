import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runTurn } = require("../../electron/engine/index.cjs");
const { consultFrontier } = require("../../electron/engine/frontier.cjs");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe("Paused turn abort (no-reply hang)", () => {
  it("stops a stalled turn promptly when aborted during a Frontier consult", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-pause-abort-"));
    fs.writeFileSync(path.join(tmp, "f0.js"), "// seed\n", "utf8");
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-pause-abort-log-"));
    let calls = 0;
    const callModel = vi.fn(async () => {
      calls += 1;
      // Three identical calls are a real stall signal, so Tier 2 opens a web consult.
      if (calls <= 3) {
        return {
          text: "",
          toolCalls: [{ id: `r${calls}`, name: "read_file", args: { path: "f0.js" } }],
        };
      }
      return { text: "Done reading.", toolCalls: [] };
    });
    let started;
    const askStarted = new Promise((resolve) => {
      started = resolve;
    });
    let releaseAsk;
    const askWeb = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseAsk = resolve;
          started();
        })
    );
    const ctl = new AbortController();
    const events = [];
    let runPromise;
    try {
      runPromise = runTurn({
        userText: "Read the files and report what they do",
        mode: "ask",
        settings: { projects: { current: tmp } },
        ctx: { dataDir },
        callModel,
        askWeb,
        signal: ctl.signal,
        onEvent: (e) => events.push(e),
      });

      await askStarted;
      expect(callModel).toHaveBeenCalledTimes(4);
      expect(askWeb).toHaveBeenCalledTimes(1);

      ctl.abort();
      const outcome = await Promise.race([
        runPromise.then((res) => ({ kind: "resolved", res })),
        wait(60).then(() => ({ kind: "hung" })),
      ]);
      expect(outcome.kind).toBe("resolved");
      expect(outcome.res.aborted).toBe(true);

      // The late web answer must not be accepted or start a rescue loop.
      releaseAsk({ ok: true, service: "deepseek", answer: "Keep reading more files and then write a report." });
      await wait(30);
      expect(callModel).toHaveBeenCalledTimes(4);
      const logFile = path.join(dataDir, "events.log");
      const raw = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
      expect(raw).not.toContain('"decision":"accept"');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("consultFrontier resolves as aborted without waiting for askWeb", async () => {
    let release;
    const askWeb = vi.fn(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const ctl = new AbortController();
    const p = consultFrontier({
      args: { question: "What next?", files: [] },
      projectDir: process.cwd(),
      askWeb,
      signal: ctl.signal,
    });
    ctl.abort();
    const outcome = await Promise.race([
      p.then((res) => ({ kind: "resolved", res })),
      wait(60).then(() => ({ kind: "hung" })),
    ]);
    expect(outcome.kind).toBe("resolved");
    expect(outcome.res.aborted).toBe(true);
    if (release) release({ ok: true, service: "gemini", answer: "late" });
  });
});
