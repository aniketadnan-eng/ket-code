import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { decideHandoff, applyWorker, buildTurnLog, hasNamedIslamicSource, routineDateQuestion, ISLAMIC_BLOCK, ISLAMIC_SOURCE_RULE } =
  require("../../electron/engine/handoff.cjs");
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

describe("fixed handoff", () => {
  it("keeps chat and routine local", () => {
    expect(decideHandoff("hi").lane).toBe("chat");
    expect(decideHandoff("hi").worker).toBe("local");
    const r = decideHandoff("Math 125 ended, 130 is starting");
    expect(r.lane).toBe("routine");
    expect(r.worker).toBe("local");
    expect(r.ask).toBe("When does 130 start?");
    expect(routineDateQuestion("add Math 130 starting 2027-01-10")).toBe(null);
  });

  it("sends maths, PDF solving and Islamic rulings to cloud", () => {
    expect(decideHandoff("solve 2x + 3 = 9").worker).toBe("cloud");
    expect(decideHandoff("solve the questions in this pdf").worker).toBe("cloud");
    expect(decideHandoff("finish this", { files: ["paper.pdf"] }).lane).toBe("pdf");
    const isl = decideHandoff("is this halal?");
    expect(isl.lane).toBe("islamic");
    expect(isl.worker).toBe("cloud");
    expect(isl.needsNamedSource).toBe(true);
  });

  it("forces the worker unless the user typed /coder or /local", () => {
    const h = decideHandoff("solve 2x + 3 = 9");
    expect(applyWorker({ worker: "local", role: "local", reason: "auto" }, h)).toMatchObject({ worker: "cloud", reason: "maths-to-bigger-model", fixedHandoff: true });
    expect(applyWorker({ worker: "cloud", role: "coder", reason: "forced-coder" }, h).worker).toBe("cloud");
    expect(applyWorker({ worker: "local", role: "local", reason: "forced-local" }, h).worker).toBe("local");
  });

  it("builds a turn log and finds named sources", () => {
    const log = buildTurnLog({ model: "cloud-1", tools: [{ name: "read_file" }, "read_file"], durationMs: 12, handoff: decideHandoff("hi") });
    expect(log).toEqual({ model: "cloud-1", tools: ["read_file"], duration_ms: 12, handoff: "chat-stays-local", lane: "chat", worker: "local" });
    expect(hasNamedIslamicSource("Sahih al-Bukhari says ...")).toBe(true);
    expect(hasNamedIslamicSource("It is fine to do it.")).toBe(false);
  });
});

describe("islamic source gate in core loop", () => {
  const run = async (answer, onEvent) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-handoff-"));
    const gateway = createToolGateway({ projectDir: tmp, mode: "ask" });
    let seenPrompt = "";
    try {
      const res = await runCoreLoop({
        userText: "is this halal?",
        projectDir: tmp,
        gateway,
        requiresNamedSource: true,
        onEvent,
        callModel: vi.fn(async ({ onTextDelta, systemPrompt }) => {
          seenPrompt = String(systemPrompt || "");
          if (onTextDelta) onTextDelta(answer);
          return { text: answer, toolCalls: [] };
        }),
      });
      return { res, seenPrompt };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  it("replaces an answer without a named source and does not stream it", async () => {
    const events = [];
    const { res, seenPrompt } = await run("It is allowed, go ahead.", (e) => events.push(e));
    expect(seenPrompt).toContain(ISLAMIC_SOURCE_RULE);
    expect(res.text).toBe(ISLAMIC_BLOCK);
    const tokens = events.filter((e) => e.token).map((e) => e.token).join("");
    expect(tokens).toBe(ISLAMIC_BLOCK);
    expect(tokens).not.toContain("go ahead");
  });

  it("streams an answer that names a source", async () => {
    const answer = "Sahih al-Bukhari reports that the Prophet forbade it.";
    const events = [];
    const { res } = await run(answer, (e) => events.push(e));
    expect(res.text).toBe(answer);
    const tokens = events.filter((e) => e.token).map((e) => e.token).join("");
    expect(tokens).toBe(answer);
  });
});
