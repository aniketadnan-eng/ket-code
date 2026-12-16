import { describe, it, expect } from "vitest";
import { runHermesClosedLoop } from "../electron/hermes-loop.cjs";

describe("hermes-closed-loop", () => {
  it("runs Cloud Hermes -> Local Qwen Critic PASS and updates TaskList plan", async () => {
    const events = [];
    const entries = [
      { id: "m-cloud", name: "cloud", url: "http://127.0.0.1:20128/v1", model: "qwen" },
      { id: "m-local", name: "qwen", url: "http://127.0.0.1:8080/v1", model: "qwen4-35b" },
    ];

    const res = await runHermesClosedLoop({
      userText: "Fix status in hello.txt",
      projectDir: "C:\\tmp",
      entries,
      settingsObj: { pipeline: { stallSec: 30, maxSteps: 10 }, models: { pick: "m-local" } },
      ctx: { roleEntry: (r) => (r === "coder" ? entries[0] : entries[1]) },
      emit: (ev) => events.push(ev),
      runnerFn: async () => ({
        ok: true,
        sessionId: "local-1",
        text: "Updated hello.txt.",
        toolResults: [{ name: "patch", args: { target: "hello.txt" }, ok: true }],
        modifiedFiles: ["hello.txt"],
      }),
      diffFn: () => "--- a/hello.txt\n+++ b/hello.txt\n-status=broken\n+status=fixed",
      criticFn: async () => ({ ok: true, skipped: false, verdict: "PASS" }),
    });

    expect(res.ok).toBe(true);
    expect(res.toolResults.some((t) => t.name === "local_qwen_critic" && t.ok)).toBe(true);
    const lastPlan = events.filter((e) => e.plan).pop().plan;
    expect(lastPlan.every((p) => p.status === "done")).toBe(true);
  });

  it("escalates to Frontier consult and resumes Hermes session when Local Qwen Critic fails", async () => {
    const calls = [];
    const entries = [
      { id: "m-cloud", name: "cloud", url: "http://127.0.0.1:20128/v1", model: "qwen" },
      { id: "m-local", name: "qwen", url: "http://127.0.0.1:8080/v1", model: "qwen4-35b" },
    ];

    const res = await runHermesClosedLoop({
      userText: "Fix parser edge case",
      projectDir: "C:\\tmp",
      entries,
      settingsObj: { pipeline: { stallSec: 30, maxSteps: 10 }, models: { pick: "m-local" } },
      ctx: { roleEntry: (r) => (r === "coder" ? entries[0] : entries[1]) },
      runnerFn: async (opts) => {
        calls.push(opts);
        return {
          ok: true,
          sessionId: "local-99",
          text: calls.length === 1 ? "First pass" : "Fixed edge case",
          toolResults: [{ name: "patch", args: { target: "parser.js" }, ok: true }],
          modifiedFiles: ["parser.js"],
        };
      },
      diffFn: () => "--- a/parser.js\n+++ b/parser.js\n+broken()",
      criticFn: async () => ({ ok: false, skipped: false, verdict: "FAIL", critique: "Missing null check" }),
      consultFn: async () => ({ service: "ChatGPT", answer: "Guard input with `if (!x) return null;`" }),
    });

    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1].resumeSessionId).toBe("local-99");
    expect(calls[1].prompt).toContain("Missing null check");
    expect(calls[1].prompt).toContain("Guard input with");
    expect(res.text).toBe("Fixed edge case");
  });
});
