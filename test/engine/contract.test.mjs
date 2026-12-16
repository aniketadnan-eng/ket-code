import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engineV2 = require("../../electron/engine/index.cjs");

describe("Engine v2 contract", () => {
  it("exports runTurn(opts) returning { ok, text, toolResults } and emits tier event", async () => {
    const events = [];
    const res = await engineV2.runTurn({
      userText: "hello",
      entries: [{ id: "e1", model: "test-model" }],
      onEvent: (e) => events.push(e),
    });
    expect(res).toBeTypeOf("object");
    expect(res.ok).toBe(true);
    expect(typeof res.text).toBe("string");
    expect(Array.isArray(res.toolResults)).toBe(true);
    expect(events.some((e) => e.tier && e.tier.id)).toBe(true);
  });

  it("returns aborted: true when signal is already aborted", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const res = await engineV2.runTurn({ signal: ctl.signal });
    expect(res.ok).toBe(false);
    expect(res.aborted).toBe(true);
    expect(Array.isArray(res.toolResults)).toBe(true);
  });
});
