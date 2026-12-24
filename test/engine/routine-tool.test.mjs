import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");
const { TOOL_SCHEMAS, validateToolArgs } = require("../../electron/engine/schema.cjs");
const { guardRoutineArgs, executeRoutineTool } = require("../../electron/engine/tools.cjs");
const { evaluatePolicy } = require("../../electron/engine/policy.cjs");

describe("routine tool", () => {
  it("is in the schema and validates", () => {
    expect(TOOL_SCHEMAS.routine.required).toEqual(["action"]);
    expect(validateToolArgs("routine", { action: "add", title: "130", date: "Monday" }).ok).toBe(true);
    expect(validateToolArgs("routine", {}).ok).toBe(false);
  });

  it("asks when a date is missing and never saves", () => {
    expect(guardRoutineArgs({ action: "add", title: "Math 130" })).toMatchObject({ ok: false, needsDate: true, ask: "When does Math 130 start?" });
    expect(guardRoutineArgs({ action: "change", match: "Math 125", new_title: "Math 130" })).toMatchObject({ ok: false, needsDate: true, ask: "When does Math 130 start?" });
    expect(guardRoutineArgs({ action: "add", title: "Lab", date: "someday" })).toMatchObject({ ok: false, needsDate: true });
    expect(guardRoutineArgs({ action: "update", match: "1", date: "2026-12-28" })).toMatchObject({ ok: true, action: "change" });
  });

  it("list is read-only; add and change need approval in ask mode", () => {
    expect(evaluatePolicy({ toolName: "routine", args: { action: "list" }, mode: "ask" }).decision).toBe("allow");
    expect(evaluatePolicy({ toolName: "routine", args: { action: "list" }, mode: "plan" }).decision).toBe("allow");
    expect(evaluatePolicy({ toolName: "routine", args: { action: "add", title: "x", date: "today" }, mode: "plan" }).decision).toBe("deny");
    expect(evaluatePolicy({ toolName: "routine", args: { action: "add", title: "x", date: "today" }, mode: "ask" }).decision).toBe("ask");
    expect(evaluatePolicy({ toolName: "routine", args: { action: "change", match: "1", date: "today" }, mode: "ask" }).decision).toBe("ask");
  });
});

describe("routine through the gateway", () => {
  const setup = (mode = "ask") => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-routine-"));
    const onAsk = vi.fn(async () => true);
    const gateway = createToolGateway({ projectDir: dataDir, mode, onAsk, dataDir });
    return { dataDir, onAsk, gateway };
  };

  it("asks for a missing date before approval and writes nothing", async () => {
    const { dataDir, onAsk, gateway } = setup();
    try {
      const res = await gateway.execute("routine", { action: "add", title: "Math 130" });
      expect(res.ok).toBe(false);
      expect(res.needsDate).toBe(true);
      expect(res.ask).toBe("When does Math 130 start?");
      expect(onAsk).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(dataDir, "routine.json"))).toBe(false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("asks before saving an add, then saves after approval", async () => {
    const { dataDir, onAsk, gateway } = setup();
    try {
      const res = await gateway.execute("routine", { action: "add", title: "Math 130", date: "2026-12-28", time: "09:40" });
      expect(onAsk).toHaveBeenCalledTimes(1);
      expect(res.ok).toBe(true);
      expect(res.task).toMatchObject({ title: "Math 130", date: "2026-12-28" });
      const store = JSON.parse(fs.readFileSync(path.join(dataDir, "routine.json"), "utf8"));
      expect(store.tasks.some((t) => t.title === "Math 130" && t.date === "2026-12-28")).toBe(true);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("lists saved tasks without approval", async () => {
    const { dataDir, onAsk, gateway } = setup();
    try {
      const add = await gateway.execute("routine", { action: "add", title: "Physics", date: "2026-12-29" });
      expect(add.ok).toBe(true);
      onAsk.mockClear();
      const list = await gateway.execute("routine", { action: "list", date: "2026-12-29" });
      expect(list.ok).toBe(true);
      expect(list.tasks.some((t) => t.title === "Physics")).toBe(true);
      expect(onAsk).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("changes an ended course only when a new start date is given", async () => {
    const { dataDir, gateway } = setup("auto");
    try {
      const add = await gateway.execute("routine", { action: "add", title: "Math 125", date: "2026-12-20" });
      expect(add.ok).toBe(true);
      const noDate = await gateway.execute("routine", { action: "change", match: "Math 125", new_title: "Math 130" });
      expect(noDate.needsDate).toBe(true);
      const ok = await gateway.execute("routine", { action: "change", match: "Math 125", new_title: "Math 130", date: "2026-12-28" });
      expect(ok.ok).toBe(true);
      expect(ok.task).toMatchObject({ title: "Math 130", date: "2026-12-28" });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
