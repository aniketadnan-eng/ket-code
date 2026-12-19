import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { runPipelineConfig, normalizeTurnOptions, snapshotTurnContext, restoreTurnContext } = require("../electron/agent.cjs");

describe("agent turn guards", () => {
  it("defaults missing userText to an empty string", () => {
    expect(normalizeTurnOptions().userText).toBe("");
    expect(normalizeTurnOptions({ userText: "hello" }).userText).toBe("hello");
  });
  it("defaults absent settings/pipeline safely and sanitizes NaN stall seconds", () => {
    expect(runPipelineConfig(null)).toEqual({ rounds: 3, maxSteps: 25, stallMs: 45000 });
    expect(runPipelineConfig({ get: () => ({ pipeline: { rounds: 5, stallSec: NaN } }) })).toEqual({ rounds: 5, maxSteps: 25, stallMs: 45000 });
  });
  it("restores existing context fields and removes turn-only fields in cleanup", () => {
    const ctx = { userText: "previous", onWebChunk: "old", stable: 1 };
    const snapshot = snapshotTurnContext(ctx);
    ctx.userText = "current";
    ctx.onWebChunk = () => {};
    ctx.webAttachments = [];
    restoreTurnContext(ctx, snapshot);
    expect(ctx).toEqual({ userText: "previous", onWebChunk: "old", stable: 1 });
  });
});
