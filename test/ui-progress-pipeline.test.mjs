// The live block + clean transcript pipeline: tool records -> short real steps -> one "Done" line.
import { describe, it, expect, beforeAll } from "vitest";
import {
  mapToolEventToStep, stepsFromTools, visibleSteps, poseForStep, doneSummary, compactProgressLog, buildSegments, groupSummary, MAX_LIVE_STEPS,
} from "../src/progress-steps.mjs";

const tool = (name, args, result, state = "done", id = `${name}-1`) => ({ id, name, args, result, state });

describe("progress steps show the real file or command", () => {
  it("read, search, glob, edit, run map to concrete rows", () => {
    expect(mapToolEventToStep(tool("read_file", { path: "engine/shell.js" }, { ok: true }))).toMatchObject({ verb: "Read", target: "engine/shell.js", kind: "read" });
    const g = mapToolEventToStep(tool("grep", { pattern: "bash.exe", path: "electron" }, { ok: true, hits: [{}, {}] }));
    expect(g).toMatchObject({ verb: "Searched", target: '"bash.exe"' });
    expect(g.detail).toContain("in electron");
    expect(g.detail).toContain("2 matches");
    expect(mapToolEventToStep(tool("glob", { pattern: "**/*.cjs" }, { ok: true, count: 12 }))).toMatchObject({ verb: "Found", detail: "12 files" });
    const e = mapToolEventToStep(tool("edit_file", { path: "engine/shell.js" }, { ok: true, added: 9, removed: 3 }));
    expect(e).toMatchObject({ verb: "Edited", target: "engine/shell.js", kind: "edit" });
    expect(e.detail).toBe("+9 \u22123");
  });
  it("shell rows carry the last output line and failures show the exit code", () => {
    const ok = mapToolEventToStep(tool("run_command", { command: "npm test" }, { ok: true, exitCode: 0, stdout: "a\n31 passed\n" }));
    expect(ok).toMatchObject({ verb: "Ran", target: "npm test", outputLine: "31 passed", kind: "run" });
    const bad = mapToolEventToStep(tool("run_command", { command: "npm test" }, { ok: false, exitCode: 1, stdout: "", stderr: "boom\n" }));
    expect(bad.failed).toBe(true);
    expect(bad.detail).toBe("exit 1");
    expect(bad.outputLine).toBe("boom");
  });
  it("bookkeeping tools never appear", () => {
    expect(mapToolEventToStep(tool("task_plan", { action: "set" }, { ok: true }))).toBe(null);
    expect(stepsFromTools([tool("task_plan", {}, {}), tool("read_file", { path: "a" }, { ok: true })])).toHaveLength(1);
  });
  it("only the newest few steps are visible, and the pose follows the step", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ id: i, kind: "read" }));
    expect(visibleSteps(many)).toHaveLength(MAX_LIVE_STEPS);
    expect(visibleSteps(many)[MAX_LIVE_STEPS - 1].id).toBe(8);
    expect(poseForStep({ kind: "edit" })).toBe("type");
    expect(poseForStep({ kind: "run" })).toBe("run");
    expect(poseForStep({ kind: "read" })).toBe("read");
    expect(poseForStep(undefined)).toBe("think");
    expect(poseForStep({ kind: "run" }, { done: true })).toBe("happy");
  });
});

describe("finished chat keeps the answer, not the work", () => {
  const tools = [
    tool("read_file", { path: "a.js" }, { ok: true }, "done", "1"),
    tool("edit_file", { path: "a.js" }, { ok: true, added: 2, removed: 1 }, "done", "2"),
    tool("edit_file", { path: "a.js" }, { ok: true, added: 1, removed: 0 }, "done", "3"),
    tool("write_file", { path: "b.js" }, { ok: true }, "done", "4"),
    tool("run_command", { command: "npm test" }, { ok: true, stdout: "ok" }, "done", "5"),
    tool("edit_file", { path: "c.js" }, { ok: false, error: "nope" }, "done", "6"),
  ];
  it("summary counts unique files that really changed and commands that ran", () => {
    expect(doneSummary(tools)).toBe("Done \u00b7 edited 2 files \u00b7 ran 1 command");
    expect(doneSummary([])).toBe("Done");
  });
  it("saved progress log has no tool output", () => {
    const log = compactProgressLog(tools);
    expect(log).toHaveLength(6);
    expect(JSON.stringify(log)).not.toContain("stdout");
    expect(log[5].failed).toBe(true);
  });
});

describe("segments and group summaries", () => {
  it("cuts narration at each step's at offset and keeps consecutive steps in one group", () => {
    const steps = [
      { name: "read_file", verb: "Read", target: "a.js", at: 5 },
      { name: "run_command", verb: "Ran", target: "npm test", at: 5 },
      { name: "edit_file", verb: "Edited", target: "a.js", at: 9 },
    ];
    const segs = buildSegments("hello world!!", steps);
    expect(segs.map((s) => s.type)).toEqual(["text", "steps", "text", "steps", "text"]);
    expect(segs[0].text).toBe("hello");
    expect(segs[1].steps).toHaveLength(2);
    expect(segs[2].text).toBe(" wor");
    expect(segs[3].steps).toHaveLength(1);
    expect(segs[4].text).toBe("ld!!");
  });
  it("folds a group into a plain grey summary", () => {
    const steps = [
      { name: "read_file", verb: "Read", target: "a.js" },
      ...Array.from({ length: 6 }, () => ({ name: "run_command", verb: "Ran", target: "npm test" })),
    ];
    expect(groupSummary(steps)).toBe("Read a file, ran 6 commands");
    const mixed = [
      ...Array.from({ length: 3 }, () => ({ name: "grep", verb: "Searched" })),
      { name: "edit_file", verb: "Edited", target: "a.js" },
      { name: "edit_file", verb: "Edited", target: "b.js" },
      { name: "edit_file", verb: "Edited", target: "c.js", failed: true },
    ];
    expect(groupSummary(mixed)).toBe("Searched 3 times, edited 3 files \u00b7 1 failed");
  });
});

describe("Activity renders", () => {
  let renderToStaticMarkup, React, Activity;
  beforeAll(async () => {
    React = (await import("react")).default;
    ({ renderToStaticMarkup } = await import("react-dom/server"));
    ({ Activity } = await import("../src/components/Activity.jsx"));
  });
  it("while running: a Working header, narration, rows and no cat", () => {
    const steps = stepsFromTools([
      { ...tool("read_file", { path: "engine/shell.js" }, { ok: true }, "done", "1"), at: 0 },
      { ...tool("run_command", { command: "npm test" }, { ok: true, stdout: "31 passed" }, "running", "2"), at: 9 },
    ]);
    const html = renderToStaticMarkup(React.createElement(Activity, { text: "Checking files now", steps, live: true, startedAt: Date.now() }));
    expect(html).toContain("Working for");
    expect(html).toContain("Checking");
    expect(html).toContain("engine/shell.js");
    expect(html).toContain("npm test");
    expect(html).toContain("act-dots");
    expect(html).not.toContain("ket-live-cat");
  });
  it("after the run: the step group folds into one summary line", () => {
    const steps = stepsFromTools([
      { ...tool("read_file", { path: "a.js" }, { ok: true }, "done", "1"), at: 0 },
      { ...tool("run_command", { command: "npm test" }, { ok: true }, "done", "2"), at: 0 },
    ]);
    const html = renderToStaticMarkup(React.createElement(Activity, { text: "All done.", steps, live: false }));
    expect(html).not.toContain("Working for");
    expect(html).toContain("Read a file, ran 1 command");
    expect(html).toContain("All done.");
  });
});
