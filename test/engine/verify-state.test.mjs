import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { createVerifyState } = require("../../electron/engine/verify-state.cjs");

describe("verification state", () => {
  it("does not count failed, nonzero, or timed-out checks as verification", () => {
    for (const result of [
      { ok: false, exitCode: 1 },
      { ok: true, exitCode: 1 },
      { ok: true, exitCode: 0, timedOut: true },
    ]) {
      const state = createVerifyState();
      state.recordToolCall("edit_file", { path: "a.js" }, { ok: true });
      state.recordToolCall("run_command", { command: "npm test" }, result);
      expect(state.isVerified).toBe(false);
    }
  });
  it("accepts an explicit zero exit status but a later failed check invalidates it", () => {
    const state = createVerifyState();
    state.recordToolCall("run_command", { command: "node --check app.js" }, { ok: true, exitCode: 0 });
    expect(state.isVerified).toBe(true);
    state.recordToolCall("run_command", { command: "npm test" }, { ok: false, exitCode: 1 });
    expect(state.isVerified).toBe(false);
  });
});
