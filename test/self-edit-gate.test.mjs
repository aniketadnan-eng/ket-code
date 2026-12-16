import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runSelfEditGate, promoteSelfEdit } = require("../electron/self-edit.cjs");

describe("Item 8: Gated Self-Editing Safety Workflow", () => {
  it("blocks promotion when any gate step (vitest / build / smoke) fails", async () => {
    const runCmd = vi.fn(async (cmd) => {
      if (cmd.includes("build:renderer")) {
        return { ok: false, code: 1, stderr: "SyntaxError in src/app.jsx" };
      }
      return { ok: true, code: 0, stdout: "OK" };
    });

    const gate = await runSelfEditGate({ stagingDir: "/tmp/staging", runCmd });
    expect(gate.ok).toBe(false);
    expect(gate.failedStep).toBe("build:renderer");

    const promo = await promoteSelfEdit({
      repoDir: "/tmp/repo",
      stagingDir: "/tmp/staging",
      gateResult: gate,
      confirmed: true,
      runCmd,
    });
    expect(promo.ok).toBe(false);
    expect(promo.reason).toContain("gate");
  });

  it("requires explicit user confirmation before promoting even when gate passes", async () => {
    const runCmd = vi.fn(async () => ({ ok: true, code: 0, stdout: "OK" }));
    const gate = await runSelfEditGate({ stagingDir: "/tmp/staging", runCmd });
    expect(gate.ok).toBe(true);

    const unconfirmed = await promoteSelfEdit({
      repoDir: "/tmp/repo",
      stagingDir: "/tmp/staging",
      gateResult: gate,
      confirmed: false,
      runCmd,
    });
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.reason).toContain("confirmation");
  });
});
