import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { parseToolArgs } = require("../../electron/engine/parse.cjs");
const { TOOL_SCHEMAS, validateToolArgs } = require("../../electron/engine/schema.cjs");
const { evaluatePolicy } = require("../../electron/engine/policy.cjs");
const { createToolGateway, resolveConfinedPath } = require("../../electron/engine/tool-gateway.cjs");
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");

describe("Engine v2: parse & schema", () => {
  it("auto-coerces JSON-stringified arrays and objects", () => {
    const raw = {
      action: "set",
      tasks: JSON.stringify([{ title: "Step 1", status: "pending" }]),
    };
    const parsed = parseToolArgs(raw, TOOL_SCHEMAS.task_plan);
    expect(parsed.ok).toBe(true);
    expect(Array.isArray(parsed.args.tasks)).toBe(true);
    expect(parsed.args.tasks[0].title).toBe("Step 1");
    expect(validateToolArgs("task_plan", parsed.args).ok).toBe(true);
  });

  it("rejects missing required arguments", () => {
    const res = validateToolArgs("edit_file", { path: "a.js", old_string: "x" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("new_string");
  });
});

describe("Engine v2: policy destructive guard", () => {
  it("never allows alwaysAllowed to bypass confirmation for destructive commands when fullAccess is false", () => {
    const res = evaluatePolicy({
      toolName: "run_command",
      args: { command: "rm -rf /tmp/foo" },
      mode: "auto",
      alwaysAllowed: ["run_command"],
      fullAccess: false,
    });
    expect(res.decision).toBe("ask");
    expect(res.destructive).toBe(true);
  });

  it("allows destructive commands only when fullAccess is explicitly true", () => {
    const res = evaluatePolicy({
      toolName: "run_command",
      args: { command: "git reset --hard HEAD" },
      mode: "auto",
      alwaysAllowed: [],
      fullAccess: true,
    });
    expect(res.decision).toBe("allow");
    expect(res.destructive).toBe(true);
  });
});

describe("Engine v2: tool-gateway, path confinement & edit_file", () => {
  it("rejects path traversal outside projectDir", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v2-"));
    try {
      const escaped = resolveConfinedPath(tmp, "../outside.txt", false);
      expect(escaped.ok).toBe(false);
      expect(escaped.error).toContain("escapes projectDir");

      const inside = resolveConfinedPath(tmp, "sub/file.txt", false);
      expect(inside.ok).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles edit_file exact, 0-match, ambiguous, and replace_all, and refreshes repomap", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v2-edit-"));
    const refreshed = [];
    const gw = createToolGateway({
      projectDir: tmp,
      mode: "edit",
      onRepoMapRefresh: (p) => refreshed.push(p),
    });

    try {
      const w = await gw.execute("write_file", { path: "demo.txt", content: "foo\nbar\nfoo\n" });
      expect(w.ok).toBe(true);
      expect(refreshed.length).toBe(1);

      const zero = await gw.execute("edit_file", { path: "demo.txt", old_string: "missing", new_string: "x" });
      expect(zero.ok).toBe(false);
      expect(zero.error).toContain("not found");

      const ambig = await gw.execute("edit_file", { path: "demo.txt", old_string: "foo", new_string: "baz" });
      expect(ambig.ok).toBe(false);
      expect(ambig.error).toContain("ambiguous");

      const all = await gw.execute("edit_file", {
        path: "demo.txt",
        old_string: "foo",
        new_string: "baz",
        replace_all: true,
      });
      expect(all.ok).toBe(true);
      expect(all.replacements).toBe(2);
      expect(refreshed.length).toBe(2);

      const exact = await gw.execute("edit_file", { path: "demo.txt", old_string: "bar", new_string: "qux" });
      expect(exact.ok).toBe(true);
      expect(exact.replacements).toBe(1);
      expect(fs.readFileSync(path.join(tmp, "demo.txt"), "utf8")).toBe("baz\nqux\nbaz\n");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Engine v2: core-loop step cap & verify-state nudges", () => {
  it("caps tool steps at 10 per pass and asks once for a final answer", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v2-loop-"));
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    let calls = 0;
    const callModel = vi.fn(async ({ tools }) => {
      if (!tools || tools.length === 0) return { text: "Final summary.", toolCalls: [] };
      calls += 1;
      return {
        text: "",
        toolCalls: [{ id: `c${calls}`, name: "list_dir", args: { path: "." } }],
      };
    });

    try {
      const res = await runCoreLoop({
        userText: "loop forever",
        projectDir: tmp,
        gateway: gw,
        callModel,
      });
      expect(res.ok).toBe(true);
      expect(res.steps).toBe(10);
      expect(res.stopped).toBe(true);
      expect(res.text).toBe("Final summary.");
      expect(callModel).toHaveBeenCalledTimes(11);
      expect(callModel.mock.calls[10][0].tools).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fires exactly one automatic nudge when edits are unverified, then stops", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v2-nudge-"));
    const gw = createToolGateway({ projectDir: tmp, mode: "edit" });
    const events = [];
    let turn = 0;
    const callModel = vi.fn(async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: "",
          toolCalls: [{ id: "w1", name: "write_file", args: { path: "a.js", content: "const x = 1;" } }],
        };
      }
      return { text: "Done editing.", toolCalls: [] };
    });

    try {
      const res = await runCoreLoop({
        userText: "write a.js",
        projectDir: tmp,
        gateway: gw,
        callModel,
        onEvent: (e) => events.push(e),
      });
      expect(res.ok).toBe(true);
      // Turn 1: write_file, Turn 2: stops without verify -> nudge fires, Turn 3: stops -> no second nudge
      expect(callModel).toHaveBeenCalledTimes(3);
      expect(events.filter((e) => e.stage === "Verify").length).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fires one automatic nudge on narration-only stop", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v2-narration-"));
    const gw = createToolGateway({ projectDir: tmp, mode: "ask" });
    const events = [];
    const callModel = vi.fn(async () => ({ text: "I will now check the files.", toolCalls: [] }));

    try {
      const res = await runCoreLoop({
        userText: "check files",
        projectDir: tmp,
        gateway: gw,
        callModel,
        onEvent: (e) => events.push(e),
      });
      expect(res.ok).toBe(true);
      expect(callModel).toHaveBeenCalledTimes(2);
      expect(events.some((e) => e.note && e.note.includes("narration_only"))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
