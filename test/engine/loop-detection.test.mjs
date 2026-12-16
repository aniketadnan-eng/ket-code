import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runCoreLoop } = require("../../electron/engine/core-loop.cjs");
const { detectStall } = require("../../electron/engine/escalation.cjs");
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

function makeTmp() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-loop-"));
  fs.writeFileSync(path.join(tmp, "f0.js"), "const v0 = 0;\n", "utf8");
  return tmp;
}

describe("Task 2: loop detection steers before halting", () => {
  it("steers an exact repeat on the third identical call", async () => {
    const tmp = makeTmp();
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    let n = 0;
    const callModel = vi.fn(async ({ tools }) => {
      if (!tools || !tools.length) return { text: "done", toolCalls: [] };
      n += 1;
      return { text: "", toolCalls: [{ id: `c${n}`, name: "read_file", args: { path: "f0.js" } }] };
    });
    try {
      const res = await runCoreLoop({ userText: "loop", projectDir: tmp, gateway: gw, callModel, maxSteps: 4 });
      expect(res.toolResults.some((r) => String(r.result?.error || "").includes("Repeat-call breaker"))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("steers an A-B-A-B cycle on the third lap", async () => {
    const tmp = makeTmp();
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    let n = 0;
    const callModel = vi.fn(async ({ tools }) => {
      if (!tools || !tools.length) return { text: "done", toolCalls: [] };
      n += 1;
      if (n >= 4) return { text: "done", toolCalls: [] };
      return {
        text: "",
        toolCalls: [
          { id: `a${n}`, name: "read_file", args: { path: "f0.js" } },
          { id: `b${n}`, name: "list_dir", args: { path: "." } },
        ],
      };
    });
    try {
      const res = await runCoreLoop({ userText: "loop", projectDir: tmp, gateway: gw, callModel, maxSteps: 6 });
      expect(res.toolResults.some((r) => String(r.result?.error || r.result?.content || "").includes("identical_cycle"))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("steers after three repeated failures", async () => {
    const tmp = makeTmp();
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    let n = 0;
    const callModel = vi.fn(async ({ tools }) => {
      if (!tools || !tools.length) return { text: "done", toolCalls: [] };
      n += 1;
      if (n >= 4) return { text: "done", toolCalls: [] };
      return { text: "", toolCalls: [{ id: `c${n}`, name: "read_file", args: { path: "nope.js" } }] };
    });
    try {
      const res = await runCoreLoop({ userText: "loop", projectDir: tmp, gateway: gw, callModel, maxSteps: 6 });
      expect(res.toolResults.some((r) => String(r.result?.content || "").includes("repeated_failures"))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("steers after three identical successful results", async () => {
    const tmp = makeTmp();
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    let n = 0;
    const callModel = vi.fn(async ({ tools }) => {
      if (!tools || !tools.length) return { text: "done", toolCalls: [] };
      n += 1;
      if (n >= 4) return { text: "done", toolCalls: [] };
      return { text: "", toolCalls: [{ id: `c${n}`, name: "list_dir", args: { path: "." } }] };
    });
    try {
      const res = await runCoreLoop({ userText: "loop", projectDir: tmp, gateway: gw, callModel, maxSteps: 6 });
      expect(res.toolResults.some((r) => String(r.result?.content || "").includes("identical_result"))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detectStall detects a cycle in tool results", () => {
    const tr = [];
    for (let i = 0; i < 3; i += 1) {
      tr.push({ name: "read_file", args: { path: "a.js" }, result: { ok: true } });
      tr.push({ name: "list_dir", args: { path: "." }, result: { ok: true } });
    }
    expect(detectStall({ toolResults: tr }).stalled).toBe(true);
    expect(detectStall({ toolResults: tr }).kind).toBe("identical_cycle");
  });

  it("does not treat repeated test runs separated by an edit as a loop", async () => {
    const tmp = makeTmp();
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    let n = 0;
    const callModel = vi.fn(async ({ tools }) => {
      if (!tools || !tools.length) return { text: "done", toolCalls: [] };
      n += 1;
      if (n % 2 === 0) {
        return { text: "", toolCalls: [{ id: `w${n}`, name: "write_file", args: { path: "f1.js", content: `v${n}` } }] };
      }
      return { text: "", toolCalls: [{ id: `r${n}`, name: "read_file", args: { path: "f0.js" } }] };
    });
    try {
      const res = await runCoreLoop({ userText: "loop", projectDir: tmp, gateway: gw, callModel, maxSteps: 8 });
      expect(res.toolResults.every((r) => !String(r.result?.error || r.result?.content || "").match(/Repeat-call breaker|identical_cycle|repeated_failures|identical_result/))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not treat read/edit alternation on a changing file as a loop", async () => {
    const tmp = makeTmp();
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    let n = 0;
    const callModel = vi.fn(async ({ tools }) => {
      if (!tools || !tools.length) return { text: "done", toolCalls: [] };
      n += 1;
      if (n % 2 === 0) {
        return { text: "", toolCalls: [{ id: `w${n}`, name: "write_file", args: { path: "f0.js", content: `version ${n}` } }] };
      }
      return { text: "", toolCalls: [{ id: `r${n}`, name: "read_file", args: { path: "f0.js" } }] };
    });
    try {
      const res = await runCoreLoop({ userText: "loop", projectDir: tmp, gateway: gw, callModel, maxSteps: 8 });
      expect(res.toolResults.every((r) => !String(r.result?.error || r.result?.content || "").match(/Repeat-call breaker|identical_cycle|repeated_failures|identical_result/))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not treat writes to several different files as a loop", async () => {
    const tmp = makeTmp();
    const gw = createToolGateway({ projectDir: tmp, mode: "auto" });
    let n = 0;
    const callModel = vi.fn(async ({ tools }) => {
      if (!tools || !tools.length) return { text: "done", toolCalls: [] };
      n += 1;
      if (n >= 4) return { text: "done", toolCalls: [] };
      return { text: "", toolCalls: [{ id: `w${n}`, name: "write_file", args: { path: `out${n}.js`, content: "ok" } }] };
    });
    try {
      const res = await runCoreLoop({ userText: "loop", projectDir: tmp, gateway: gw, callModel, maxSteps: 6 });
      expect(res.toolResults.every((r) => !String(r.result?.error || r.result?.content || "").match(/Repeat-call breaker|identical_cycle|repeated_failures|identical_result/))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

});
