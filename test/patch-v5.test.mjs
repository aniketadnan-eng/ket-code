import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { parseArgs } = require("../bin/ket-cli.cjs");

describe("Patch V5: CLI arg parsing & breaker docs", () => {
  it("preserves explicit 0 for --max-steps and --retries without leaking into goal", () => {
    const res = parseArgs(["fix", "bug", "--max-steps", "0", "--retries", "0"]);
    expect(res.error).toBeNull();
    expect(res.maxSteps).toBe(0);
    expect(res.retries).toBe(0);
    expect(res.goal).toBe("fix bug");
  });

  it("rejects non-numeric or negative numeric flags cleanly", () => {
    const badNan = parseArgs(["fix", "--max-steps", "abc"]);
    expect(badNan.error).toContain("invalid value");
    expect(badNan.maxSteps).toBeNull();
    expect(badNan.goal).toBe("fix");

    const badNeg = parseArgs(["fix", "--retries", "-2"]);
    expect(badNeg.error).toContain("invalid value");
    expect(badNeg.retries).toBeNull();
  });
});