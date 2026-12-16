import { describe, it, expect, vi } from "vitest";
import { createTokenBatcher, sliceVisibleMessages } from "../src/stream-batcher.mjs";

describe("Item 9: Stream Token Batching & Message Windowing", () => {
  it("batches 200 rapid token pushes into a single flush within ~40ms", async () => {
    const flushes = [];
    const batcher = createTokenBatcher({
      onFlush: (text) => flushes.push(text),
      intervalMs: 35,
    });

    for (let i = 0; i < 200; i++) {
      batcher.push(`t${i} `);
    }

    expect(flushes.length).toBe(0);
    await new Promise((r) => setTimeout(r, 60));
    expect(flushes.length).toBe(1);
    expect(flushes[0]).toContain("t0 ");
    expect(flushes[0]).toContain("t199 ");
  });

  it("flush() immediately delivers buffered text and clears timer", () => {
    const flushes = [];
    const batcher = createTokenBatcher({
      onFlush: (text) => flushes.push(text),
      intervalMs: 40,
    });

    batcher.push("hello ");
    batcher.push("world");
    batcher.flush();

    expect(flushes).toEqual(["hello world"]);
    batcher.flush();
    expect(flushes).toEqual(["hello world"]);
  });

  it("sliceVisibleMessages caps 150-message thread to 60 visible DOM items", () => {
    const msgs = Array.from({ length: 150 }, (_, i) => ({ role: "user", text: `m${i}` }));
    const { visible, hiddenCount } = sliceVisibleMessages(msgs, 60);
    expect(visible.length).toBe(60);
    expect(hiddenCount).toBe(90);
    expect(visible[0].text).toBe("m90");
    expect(visible[59].text).toBe("m149");
  });
});
