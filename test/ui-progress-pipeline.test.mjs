// The live block + clean transcript pipeline: tool records -> short real steps -> one "Done" line.
import { describe, it, expect, beforeAll } from "vitest";
import {
  mapToolEventToStep, stepsFromTools, groupSummary, buildSegments, compactProgressLog,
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
});

describe("steps and narration keep their order", () => {
  const tools = [
    { ...tool("read_file", { path: "a.js" }, { ok: true }, "done", "1"), at: 0 },
    { ...tool("run_command", { command: "npm test" }, { ok: true, stdout: "ok" }, "done", "2"), at: 0 },
    { ...tool("edit_file", { path: "a.js" }, { ok: true, added: 2, removed: 1 }, "done", "3"), at: 24 },
    { ...tool("run_command", { command: "npm test" }, { ok: false, exitCode: 1 }, "done", "4"), at: 24 },
  ];
  const text = "Reading the file first. Now fixing it.";
  it("splits the text at each step", () => {
    const segs = buildSegments(text, stepsFromTools(tools));
    expect(segs.map((s) => s.type)).toEqual(["tools", "text", "tools", "text"]);
    expect(segs[0].steps).toHaveLength(2);
    expect(segs[1].text).toBe("Reading the file first. ");
    expect(segs[2].steps).toHaveLength(2);
    expect(segs[3].text).toBe("Now fixing it.");
  });
  it("text only, steps only and out-of-range offsets are safe", () => {
    expect(buildSegments("hello", [])).toEqual([{ type: "text", text: "hello" }]);
    expect(buildSegments("", stepsFromTools(tools)).map((s) => s.type)).toEqual(["tools"]);
    expect(buildSegments("hi", [{ at: 99, name: "read_file" }]).map((s) => s.type)).toEqual(["text", "tools"]);
  });
  it("summary reads like the reference: Read a file, ran 6 commands", () => {
    const many = [{ name: "read_file" }, ...Array.from({ length: 6 }, () => ({ name: "run_command" }))];
    expect(groupSummary(many)).toBe("Read a file, ran 6 commands");
    expect(groupSummary([{ name: "grep" }, { name: "grep" }, { name: "grep" }, { name: "edit_file" }, { name: "edit_file" }])).toBe("Searched 3 times, edited 2 files");
    expect(groupSummary([{ name: "run_command", failed: true }])).toBe("Ran a command \u00b7 1 failed");
  });
  it("the saved log keeps order info and no tool output", () => {
    const log = compactProgressLog(tools);
    expect(log).toHaveLength(4);
    expect(log[2].at).toBe(24);
    expect(JSON.stringify(log)).not.toContain("stdout");
    expect(buildSegments(text, log).map((s) => s.type)).toEqual(["tools", "text", "tools", "text"]);
  });
});

describe("Activity renders", () => {
  let renderToStaticMarkup, React, Activity;
  beforeAll(async () => {
    if (typeof globalThis.window === "undefined") globalThis.window = {};
    React = (await import("react")).default;
    ({ renderToStaticMarkup } = await import("react-dom/server"));
    ({ Activity } = await import("../src/components/Activity.jsx"));
  });
  const md = (t) => React.createElement("p", { className: "body" }, t);
  const steps = stepsFromTools([
    { ...tool("read_file", { path: "engine/shell.js" }, { ok: true }, "done", "1"), at: 0 },
    { ...tool("run_command", { command: "npm test" }, { ok: true, stdout: "31 passed" }, "running", "2"), at: 0 },
  ]);
  it("live: Working header, narration, real rows and a running marker", () => {
    const html = renderToStaticMarkup(React.createElement(Activity, { text: "", steps, live: true, startedAt: Date.now(), renderText: md }));
    expect(html).toContain("Working");
    expect(html).toContain("engine/shell.js");
    expect(html).toContain("npm test");
    expect(html).toContain("ket-mark");
    expect(html).toContain("31 passed");
  });
  it("finished: rows fold into one summary line, text stays", () => {
    const done = steps.map((s) => ({ ...s, state: "done" }));
    const html = renderToStaticMarkup(React.createElement(Activity, { text: "All good.", steps: done, live: false, renderText: md }));
    expect(html).toContain("Read a file, ran a command");
    expect(html).not.toContain("engine/shell.js");
    expect(html).not.toContain("Working");
    expect(html).toContain("All good.");
  });
});
