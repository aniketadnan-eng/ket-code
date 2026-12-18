import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { cleanRequest, buildSendKeys, normalizeAction } = require("../electron/computer-use.cjs");
const { ENGINE_TOOL_DEFS } = require("../electron/engine/tools.cjs");
const { validateToolArgs } = require("../electron/engine/schema.cjs");
const { evaluatePolicy } = require("../electron/engine/policy.cjs");

describe("computer_use helper", () => {
  it("normalizes action aliases", () => {
    expect(normalizeAction("open")).toBe("open_app");
    expect(normalizeAction("type")).toBe("type_text");
    expect(normalizeAction("press_key")).toBe("press_key");
    expect(normalizeAction("capture")).toBe("screenshot");
    expect(normalizeAction("dance")).toBe(null);
  });

  it("builds SendKeys strings for names and chords", () => {
    expect(buildSendKeys("Enter")).toBe("{ENTER}");
    expect(buildSendKeys("ctrl+a")).toBe("^a");
    expect(buildSendKeys("Ctrl+Shift+S")).toBe("^+s");
    expect(buildSendKeys("Alt+F4")).toBe("%{F4}");
    expect(buildSendKeys("{ESC}")).toBe("{ESC}");
  });

  it("validates arguments for each action", () => {
    expect(cleanRequest({ action: "open_app" }).error).toMatch(/needs 'app'/);
    expect(cleanRequest({ action: "type_text" }).error).toMatch(/needs 'text'/);
    expect(cleanRequest({ action: "press_key" }).error).toMatch(/needs 'key'/);
    expect(cleanRequest({ action: "click", x: 1 }).error).toMatch(/needs numeric x and y/);
    expect(cleanRequest({ action: "bogus" }).error).toMatch(/Unknown computer action/);

    const type = cleanRequest({ action: "type", pid: 42, text: "hello" });
    expect(type.req).toMatchObject({ action: "type_text", pid: 42, text: "hello" });

    const key = cleanRequest({ action: "press_key", key: "Ctrl+V" });
    expect(key.req).toMatchObject({ action: "press_key", key: "Ctrl+V", sendkeys: "^v" });
  });
});

describe("computer_use engine registration", () => {
  it("is in the engine tool list with a schema", () => {
    const def = ENGINE_TOOL_DEFS.find((t) => t.name === "computer_use");
    expect(def).toBeTruthy();
    expect(def.inputSchema.required).toContain("action");
    expect(validateToolArgs("computer_use", { action: "open_app", app: "notepad" }).ok).toBe(true);
    expect(validateToolArgs("computer_use", {}).ok).toBe(false);
    expect(validateToolArgs("computer_use", { action: "type_text", text: "hi", pid: 7 }).ok).toBe(true);
    expect(validateToolArgs("computer_use", { action: "type_text", pid: "7" }).ok).toBe(false);
  });

  it("follows policy: denied in plan, asks in ask mode, allowed with full access", () => {
    expect(evaluatePolicy({ toolName: "computer_use", args: { action: "open_app" }, mode: "plan" }).decision).toBe("deny");
    expect(evaluatePolicy({ toolName: "computer_use", args: { action: "open_app" }, mode: "ask" }).decision).toBe("ask");
    expect(evaluatePolicy({ toolName: "computer_use", args: { action: "open_app" }, mode: "auto" }).decision).toBe("allow");
    expect(evaluatePolicy({ toolName: "computer_use", args: { action: "type_text" }, mode: "ask", fullAccess: true }).decision).toBe("allow");
  });
});
