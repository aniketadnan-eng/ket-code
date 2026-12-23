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

  it("routes plain messages and follow-ups to the Chat role (qwen), and real coding requests to the Coder role", async () => {
    const plain = await classifyIntent({ userText: "Reply with exactly: HELLO" });
    expect(plain.intent).toBe("chat");
    const followUp = await classifyIntent({ userText: "what is 2+2", hasHistory: true });
    expect(followUp.intent).toBe("chat");
    const taskFollowUp = await classifyIntent({ userText: "Fix the bug in electron/main.cjs", hasHistory: true });
    expect(taskFollowUp.intent).toBe("task");
  });

  it("with chat history, a short answer to the assistant's question is a follow-up task, never a clarify", async () => {
    const callLocal = vi.fn(async () => ({ text: "CLARIFY" }));
    const res = await classifyIntent({ userText: "the safe backups", hasHistory: true, lastAssistantText: "Which files should I restore?", callLocal });
    expect(res).toMatchObject({ intent: "task", fastPath: true, followUp: true });
    expect(callLocal).not.toHaveBeenCalled();

    const vague = await classifyIntent({ userText: "code", hasHistory: true, callLocal });
    expect(vague.intent).toBe("task");
    expect(callLocal).not.toHaveBeenCalled();

    const confirm = await classifyIntent({ userText: "yes", hasHistory: true });
    expect(confirm.intent).toBe("task");
  });

  it("fast-critic skips callLocal on small verified diffs, and runs on unverified diffs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-fc-"));
    execSync("git init", { cwd: tmp, stdio: "pipe" });
    fs.writeFileSync(path.join(tmp, "a.js"), "const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(tmp, "big.js"), "// seed\n", "utf8");
    execSync('git add a.js big.js && git -c user.name="KetCode Test" -c user.email="ketcode-test@example.invalid" commit -m init', { cwd: tmp, stdio: "pipe" });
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

      // Clean single-file edits now auto-skip the local LLM reviewer even when unverified.
      const unverifiedSingle = await reviewEdits({
        userText: "update x",
        projectDir: tmp,
        editedFiles: ["a.js"],
        isVerified: false,
        callLocal,
      });
      expect(unverifiedSingle.ok).toBe(true);
      expect(callLocal).not.toHaveBeenCalled();

      // A large multi-file unverified diff still gets the local reviewer.
      fs.writeFileSync(path.join(tmp, "big.js"), Array.from({ length: 120 }, (_, i) => `const line${i} = ${i};`).join("\n") + "\n", "utf8");
      const unverifiedRes = await reviewEdits({
        userText: "update a and big",
        projectDir: tmp,
        editedFiles: ["a.js", "big.js"],
        isVerified: false,
        callLocal,
      });
      expect(unverifiedRes.ok).toBe(true);
      expect(callLocal).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("executes end-to-end edit_file in a temp git workspace and emits tool and diff events", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-e2e-"));
    execSync("git init", { cwd: tmp, stdio: "pipe" });
    fs.writeFileSync(path.join(tmp, "app.js"), "const val = 1;\n", "utf8");
    execSync('git add app.js && git -c user.name="KetCode Test" -c user.email="ketcode-test@example.invalid" commit -m init', { cwd: tmp, stdio: "pipe" });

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

  it("completes 5 consecutive turns (chat -> tool -> short follow-up -> error -> recovery) with tokens and done", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-5turn-"));
    const history = [];

    const runOne = async (userText, callModel) => {
      const events = [];
      const res = await runTurn({
        userText,
        history: [...history],
        mode: "auto",
        settings: { projects: { current: tmp } },
        callModel,
        onEvent: (e) => events.push(e),
      });
      history.push({ role: "user", text: userText });
      history.push({ role: "assistant", text: res.text });
      expect(events.some((e) => typeof e.token === "string" && e.token.length > 0)).toBe(true);
      expect(events.some((e) => e.done === true)).toBe(true);
      return res;
    };

    try {
      // Turn 1: chat
      const t1 = await runOne("hi");
      expect(t1.ok).toBe(true);

      // Turn 2: task with tool call
      let s2 = 0;
      const t2 = await runOne("create note.txt", async ({ onTextDelta }) => {
        s2 += 1;
        if (s2 === 1) return { text: "", toolCalls: [{ id: "w1", name: "write_file", args: { path: "note.txt", content: "ok" } }] };
        onTextDelta("Created note.txt.");
        return { text: "Created note.txt.", toolCalls: [] };
      });
      expect(t2.ok).toBe(true);

      // Turn 3: short follow-up ("ok") with history -> must NOT be swallowed by chat/clarify
      const t3 = await runOne("ok", async ({ onTextDelta }) => {
        onTextDelta("Continuing with next step.");
        return { text: "Continuing with next step.", toolCalls: [] };
      });
      expect(t3.text).toBe("Continuing with next step.");

      // Turn 4: provider error surfaced visibly
      const t4 = await runOne("check status", async ({ onTextDelta }) => {
        const msg = "Error: 429 rate limit";
        onTextDelta(msg);
        return { text: msg, toolCalls: [] };
      });
      expect(t4.text).toContain("429");

      // Turn 5: recovery
      const t5 = await runOne("try again", async ({ onTextDelta }) => {
        onTextDelta("Recovered.");
        return { text: "Recovered.", toolCalls: [] };
      });
      expect(t5.text).toBe("Recovered.");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not emit duplicate { token } when response was already streamed", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-nodup-"));
    const events = [];
    const callModel = vi.fn(async ({ onTextDelta }) => {
      onTextDelta("chunk1 ");
      onTextDelta("chunk2");
      return { text: "chunk1 chunk2", toolCalls: [] };
    });

    try {
      const res = await runTurn({
        prompt: "explain this file",
        settings: { projects: { current: tmp } },
        callModel,
        onEvent: (e) => events.push(e),
      });
      expect(res.ok).toBe(true);
      const tokens = events.filter((e) => typeof e.token === "string").map((e) => e.token);
      expect(tokens).toEqual(["chunk1 ", "chunk2"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
