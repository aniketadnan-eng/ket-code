import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { defaults } = require("../../electron/settings.cjs");
const { classifyIntent } = require("../../electron/engine/router.cjs");
const { reviewEdits } = require("../../electron/engine/critic.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

describe("Phase 6: E2E Engine v2 & Fast-Paths", () => {
  it("resolves default pipeline.engine === 'v2'", () => {
    expect(defaults().pipeline.engine).toBe("v2");
  });

  it("0ms router fast-path skips callLocal on clear coding tasks, but clarifies vague 'code'", async () => {
    const callLocal = vi.fn(async () => ({ text: "TASK" }));

    const fast = await classifyIntent({ userText: "Fix the bug in electron/main.cjs", callLocal });
    expect(fast.intent).toBe("task");
    expect(fast.fastPath).toBe(true);
    expect(callLocal).not.toHaveBeenCalled();

    const vague = await classifyIntent({ userText: "code", callLocal });
    expect(vague.intent).toBe("clarify");
    expect(callLocal).not.toHaveBeenCalled();
  });

  it("fast-critic skips callLocal on small verified diffs, and runs on unverified diffs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-fc-"));
    execSync("git init", { cwd: tmp, stdio: "pipe" });
    fs.writeFileSync(path.join(tmp, "a.js"), "const x = 1;\n", "utf8");
    execSync("git add a.js && git commit -m init", { cwd: tmp, stdio: "pipe" });
    fs.writeFileSync(path.join(tmp, "a.js"), "const x = 2;\n", "utf8");

    const callLocal = vi.fn(async () => ({ text: "OK" }));
    try {
      const verifiedRes = await reviewEdits({
        userText: "update x",
        projectDir: tmp,
        editedFiles: ["a.js"],
        isVerified: true,
        callLocal,
      });
      expect(verifiedRes.ok).toBe(true);
      expect(callLocal).not.toHaveBeenCalled();

      const unverifiedRes = await reviewEdits({
        userText: "update x",
        projectDir: tmp,
        editedFiles: ["a.js"],
        isVerified: false,
        callLocal,
      });
      expect(unverifiedRes.ok).toBe(true);
      expect(callLocal).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("executes end-to-end edit_file in a temp git workspace and emits tier, tool, and diff events", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-e2e-"));
    execSync("git init", { cwd: tmp, stdio: "pipe" });
    fs.writeFileSync(path.join(tmp, "app.js"), "const val = 1;\n", "utf8");
    execSync("git add app.js && git commit -m init", { cwd: tmp, stdio: "pipe" });

    const events = [];
    let step = 0;
    const callModel = vi.fn(async () => {
      step += 1;
      if (step === 1) {
        return {
          text: "",
          toolCalls: [
            { id: "e1", name: "edit_file", args: { path: "app.js", old_string: "val = 1", new_string: "val = 2" } },
          ],
        };
      }
      if (step === 2) {
        return {
          text: "",
          toolCalls: [{ id: "c1", name: "run_command", args: { command: "node --check app.js" } }],
        };
      }
      return { text: "Updated app.js", toolCalls: [] };
    });

    try {
      const res = await runTurn({
        userText: "Update val to 2 in app.js",
        mode: "auto",
        settings: { projects: { current: tmp } },
        callModel,
        checkpointId: "cp-e2e",
        onEvent: (e) => events.push(e),
      });

      expect(res.ok).toBe(true);
      expect(fs.readFileSync(path.join(tmp, "app.js"), "utf8")).toBe("const val = 2;\n");
      expect(events.some((e) => e.tier?.id === "cloud")).toBe(true);
      expect(events.some((e) => e.tool?.name === "edit_file" && e.tool?.state === "done")).toBe(true);
      const diffEvt = events.find((e) => e.diff);
      expect(diffEvt).toBeTruthy();
      expect(diffEvt.diff.files).toEqual(["app.js"]);
      expect(diffEvt.diff.patch).toContain("+const val = 2;");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("emits { token } and returns non-empty text for 'hi' chat messages", async () => {
    const events = [];
    const res = await runTurn({
      userText: "hi",
      onEvent: (e) => events.push(e),
    });
    expect(res.ok).toBe(true);
    expect(res.text.length).toBeGreaterThan(0);
    expect(events.some((e) => typeof e.token === "string" && e.token.length > 0)).toBe(true);
  });
});
