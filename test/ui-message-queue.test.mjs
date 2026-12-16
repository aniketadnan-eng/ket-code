import { describe, it, expect } from "vitest";
import { enqueueMessage, dequeueMessage } from "../src/message-queue.mjs";

describe("Item 5: UI message queue", () => {
  it("enqueues non-empty messages in FIFO order", () => {
    let q = [];
    q = enqueueMessage(q, "first");
    q = enqueueMessage(q, "second");
    q = enqueueMessage(q, "   ");
    expect(q).toEqual(["first", "second"]);
  });

  it("dequeues the next message and returns remaining queue", () => {
    const { next, rest } = dequeueMessage(["first", "second"]);
    expect(next).toBe("first");
    expect(rest).toEqual(["second"]);

    const empty = dequeueMessage([]);
    expect(empty.next).toBeNull();
    expect(empty.rest).toEqual([]);
  });
});
