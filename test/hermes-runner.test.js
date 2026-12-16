import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { runHermesTask, normalizeBaseUrl } from "../electron/hermes-runner.cjs";

function makeFakeSpawn(lines, { exitCode = 0, stderrLines = [] } = {}) {
  return () => {
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    queueMicrotask(() => {
      for (const s of stderrLines) child.stderr.write(s + "\n");
      child.stderr.end();
      for (const l of lines) child.stdout.write(l + "\n");
      child.stdout.end();
      child.emit("close", exitCode);
    });
    return child;
  };
}

describe("hermes-runner", () => {
  it("normalizes OpenAI-compatible base URLs", () => {
    expect(normalizeBaseUrl("http://127.0.0.1:20128/v1/")).toBe("http://127.0.0.1:20128/v1");
    expect(normalizeBaseUrl("http://127.0.0.1:31415/v1/chat/completions")).toBe("http://127.0.0.1:31415/v1");
  });

  it("streams real Hermes tool_use, tool_result, text deltas, and modifiedFiles", async () => {
    const events = [];
    const ndjson = [
      JSON.stringify({ type: "system", subtype: "init", model: "qwen", session_id: "" }),
      JSON.stringify({ type: "tool_use", name: "read_file", tool_call_id: "call_1", input: { path: "hello.txt" } }),
      JSON.stringify({ type: "tool_result", name: "read_file", tool_call_id: "call_1", output: "{\"content\":\"1|status=broken\"}", duration_ms: 12, is_error: false }),
      JSON.stringify({ type: "tool_use", name: "patch", tool_call_id: "call_2", input: { path: "hello.txt", old_string: "broken", new_string: "fixed" } }),
      JSON.stringify({ type: "tool_result", name: "patch", tool_call_id: "call_2", output: "{\"success\":true,\"files_modified\":[\"C:\\\\tmp\\\\hello.txt\"]}", duration_ms: 15, is_error: false }),
      JSON.stringify({ type: "text", text: "Fixed " }),
      JSON.stringify({ type: "text", text: "hello.txt." }),
      JSON.stringify({ type: "result", session_id: "local-abc", exit_code: 0, text: "Fixed hello.txt.", tokens: { total: 100 }, duration_ms: 500 }),
      "session_id: local-abc",
    ];

    const res = await runHermesTask({
      prompt: "Fix hello.txt",
      projectDir: "C:\\tmp",
      entry: { name: "cloud", url: "http://127.0.0.1:20128/v1", apiKey: "k", model: "qwen" },
      emit: (ev) => events.push(ev),
      spawnFn: makeFakeSpawn(ndjson, { exitCode: 0, stderrLines: ["Session: local-abc"] }),
    });

    expect(res.ok).toBe(true);
    expect(res.sessionId).toBe("local-abc");
    expect(res.text).toBe("Fixed hello.txt.");
    expect(res.toolResults).toHaveLength(2);
    expect(res.modifiedFiles).toEqual(["C:\\tmp\\hello.txt"]);
    expect(events.some((e) => e.tool && e.tool.name === "patch" && e.tool.state === "running")).toBe(true);
    expect(events.some((e) => e.tool && e.tool.name === "patch" && e.tool.state === "done")).toBe(true);
    expect(events.filter((e) => e.token).map((e) => e.token).join("")).toBe("Fixed hello.txt.");
  });

  it("surfaces non-zero exit codes loudly instead of returning silent empty text", async () => {
    const res = await runHermesTask({
      prompt: "Say hi",
      projectDir: "C:\\tmp",
      entry: { name: "cloud", url: "http://127.0.0.1:59999/v1", apiKey: "k", model: "bad-model" },
      spawnFn: makeFakeSpawn(
        [JSON.stringify({ type: "result", exit_code: 130, text: "" })],
        { exitCode: 130, stderrLines: ["Connection refused"] }
      ),
    });

    expect(res.ok).toBe(false);
    expect(res.error).toContain("Connection refused");
  });
});
