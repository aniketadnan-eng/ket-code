import { describe, it, expect, vi } from "vitest";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { consultFrontier } = require("../../electron/engine/frontier.cjs");

describe("WebConsult cancel wiring in frontier", () => {
  it("passes signal to askWeb and aborts cleanly", async () => {
    const controller = new AbortController();
    let receivedSignal = null;
    const askWeb = vi.fn(async (opts) => {
      receivedSignal = opts.signal;
      controller.abort();
      return { ok: true, answer: "late" };
    });

    const res = await consultFrontier({
      args: { service: "gemini", question: "hello" },
      askWeb,
      signal: controller.signal,
    });

    expect(receivedSignal).toBe(controller.signal);
    expect(res.ok).toBe(false);
    expect(res.aborted).toBe(true);
  });
});
