// Session isolation rules in the renderer (the "blue ball shows in the wrong chat" bug).
import { describe, it, expect } from "vitest";
import {
  streamFor,
  setStreamIn,
  isStreamStuck,
  shouldQueueForSession,
  createLiveSessions,
  pickQueuedForSession,
  filterApprovalsForSession,
  STREAM_STUCK_MS,
} from "../src/session-state.mjs";

describe("renderer session isolation", () => {
  it("each chat keeps its own stream; an idle chat shows no stream while another is busy", () => {
    let streams = {};
    streams = setStreamIn(streams, "chat-1", { sessionId: "chat-1", turnId: "t1", t0: 1000, lastEvAt: 1000 });
    expect(streamFor(streams, "chat-1")?.turnId).toBe("t1");
    expect(streamFor(streams, "chat-2")).toBe(null);
    expect(streamFor(streams, null)).toBe(null);
    // removing chat-1 does not touch chat-2
    streams = setStreamIn(streams, "chat-2", { sessionId: "chat-2", turnId: "t2", t0: 2000, lastEvAt: 2000 });
    streams = setStreamIn(streams, "chat-1", null);
    expect(streamFor(streams, "chat-1")).toBe(null);
    expect(streamFor(streams, "chat-2")?.turnId).toBe("t2");
  });

  it("sending in chat 2 is not blocked by chat 1 thinking", () => {
    const now = 10_000;
    const streams = {
      "chat-1": { sessionId: "chat-1", turnId: "t1", t0: now - 2000, lastEvAt: now - 1000 },
      "chat-2": { sessionId: "chat-2", turnId: "t2", t0: now - 1000, lastEvAt: now - 500 },
    };
    expect(shouldQueueForSession(streams, "chat-1", now)).toBe(true);
    expect(shouldQueueForSession(streams, "chat-2", now)).toBe(true);
    expect(shouldQueueForSession(streams, "chat-3", now)).toBe(false);
    expect(shouldQueueForSession(streams, null, now)).toBe(false);
    // a turn with no events for over 90 s is treated as hung, not busy
    const stale = { "chat-1": { sessionId: "chat-1", turnId: "t1", t0: now - STREAM_STUCK_MS - 5000, lastEvAt: now - STREAM_STUCK_MS - 5000 } };
    expect(isStreamStuck(stale["chat-1"], now)).toBe(true);
    expect(shouldQueueForSession(stale, "chat-1", now)).toBe(false);
    expect(shouldQueueForSession(streams, "chat-1", now + STREAM_STUCK_MS + 1, STREAM_STUCK_MS)).toBe(false);
  });

  it("live session copies update one chat without touching another", () => {
    const live = createLiveSessions();
    live.set({ id: "chat-1", title: "One", mode: 0, msgs: [{ r: "u", text: "hi" }, { r: "b", text: "" }] });
    live.set({ id: "chat-2", title: "Two", mode: 0, msgs: [{ r: "u", text: "other" }] });
    const next = live.patch("chat-1", (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, text: "answer one" } : m)));
    expect(next.msgs[1].text).toBe("answer one");
    expect(live.get("chat-1").msgs[1].text).toBe("answer one");
    expect(live.get("chat-2").msgs[0].text).toBe("other");
    // fallback creates the entry when the chat was opened before the turn started
    const fromFallback = live.patch("chat-3", (msgs) => [...msgs, { r: "u", text: "late" }], { id: "chat-3", title: "Three", msgs: [] });
    expect(fromFallback.msgs).toHaveLength(1);
    live.delete("chat-1");
    expect(live.get("chat-1")).toBeUndefined();
  });

  it("a new turn's seeded list replaces the chat's old copy (second message keeps its user bubble)", () => {
    const live = createLiveSessions();
    const turn1 = { id: "chat-1", title: "One", msgs: [{ r: "u", text: "first" }, { r: "b", text: "" }] };
    live.set(turn1);
    live.patch("chat-1", (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, text: "answer one" } : m)));
    // turn 2 starts: seeded = [u1, b1, u2, b2]
    const seeded2 = [...live.get("chat-1").msgs, { r: "u", text: "second" }, { r: "b", text: "" }];
    live.set({ id: "chat-1", title: "One", msgs: seeded2 });
    live.patch("chat-1", (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, text: "answer two" } : m)));
    const msgs = live.get("chat-1").msgs;
    expect(msgs.map((m) => m.r)).toEqual(["u", "b", "u", "b"]);
    expect(msgs.map((m) => m.text)).toEqual(["first", "answer one", "second", "answer two"]);
    // Map-style set(id, session) also stores under the chat id
    const other = { id: "chat-2", msgs: [{ r: "u", text: "x" }] };
    live.set("chat-2", other);
    expect(live.get("chat-2")).toEqual(other);
    expect(live.get("chat-1").msgs).toHaveLength(4);
  });

  it("queued messages stay with their own chat and drain only when that chat is open and idle", () => {
    const queue = [{ text: "queued for one", sessionId: "chat-1" }];
    const busy = { "chat-1": { sessionId: "chat-1", turnId: "t1", t0: 1, lastEvAt: Date.now() } };
    // user is on chat-2 → chat-1's queued message must not be sent into chat-2
    let pick = pickQueuedForSession(queue, "chat-2", busy);
    expect(pick.next).toBe(null);
    expect(pick.rest).toEqual(queue);
    // user returns to chat-1 while it is still busy → wait
    pick = pickQueuedForSession(queue, "chat-1", busy);
    expect(pick.next).toBe(null);
    // chat-1 finishes and is open → send its queued message
    pick = pickQueuedForSession(queue, "chat-1", {});
    expect(pick.next).toEqual({ text: "queued for one", sessionId: "chat-1" });
    expect(pick.rest).toEqual([]);
    expect(pickQueuedForSession([], "chat-1", {}).next).toBe(null);
  });

  it("approval cards stay with the chat that asked", () => {
    const approvals = {
      a1: { id: "a1", name: "run_command", sessionId: "chat-1", state: "asked" },
      a2: { id: "a2", name: "write_file", sessionId: "chat-2", state: "asked" },
      a3: { id: "a3", name: "edit_file", sessionId: null, state: "asked" },
    };
    const forOne = filterApprovalsForSession(approvals, "chat-1");
    expect(Object.keys(forOne).sort()).toEqual(["a1", "a3"]);
    const forTwo = filterApprovalsForSession(approvals, "chat-2");
    expect(Object.keys(forTwo).sort()).toEqual(["a2", "a3"]);
    expect(Object.keys(filterApprovalsForSession(approvals, null)).sort()).toEqual(["a1", "a2", "a3"]);
  });
});
