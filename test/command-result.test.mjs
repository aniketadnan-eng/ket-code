import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { formatCommandResult } = require("../electron/command-result.cjs");
const { capToolOutput } = require("../electron/util.cjs");

describe("verification command reporting", () => {
  it("reports the exact nonzero exit, failure status and retained final test summary", () => {
    const output = `${"x".repeat(20000)}\nTest Files 1 failed | 2 passed\nEXIT=1`;
    const result = formatCommandResult(Object.assign(new Error("Command failed"), { code: 1 }), output, "stderr");
    expect(result).toMatchObject({ ok: false, exitCode: 1, exit: 1, status: "failed", timedOut: false });
    expect(result.stdout).toContain("[truncated");
    expect(result.stdout).toContain("Test Files 1 failed | 2 passed");
    expect(result.stdout).toContain("EXIT=1");
  });
  it("reports timeouts instead of suggesting the command completed", () => {
    const result = formatCommandResult(Object.assign(new Error("Command timed out"), { killed: true, signal: "SIGTERM", code: null }));
    expect(result).toMatchObject({ ok: false, exitCode: null, timedOut: true, status: "timed_out" });
  });
  it("marks truncation and keeps actionable tail output", () => {
    const text = "first line\n" + "a".repeat(30000) + "\nfinal: tests passed\nEXIT=0";
    const result = capToolOutput(text, 12000);
    expect(result).toContain("truncated");
    expect(result).toContain("showing head + tail");
    expect(result).toContain("final: tests passed");
    expect(result).toContain("EXIT=0");
  });
});
