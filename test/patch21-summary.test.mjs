import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
const { pickChunk, buildSummaryMessages, summaryMessage, maybeSummarize } = req("../electron/summarize.cjs");
const mkMsgs = (n) => Array.from({ length: n }, (_, i) => ({ r: i % 2 === 0 ? "u" : "b", text: "m" + i }));
const entry = { url: "http://x/v1", protocol: "openai", model: "m", apiKey: "k" };
describe("patch 21 - summary logic", () => {
  it("M1 30 messages: the oldest 6 are due", () => {
    const c = pickChunk(mkMsgs(30), 0);
    expect(c.from).toBe(0);
    expect(c.to).toBe(6);
    expect(c.items.length).toBe(6);
  });
  it("M2 27 messages: not enough new old ones, null", () => {
    expect(pickChunk(mkMsgs(27), 0)).toBe(null);
  });
  it("M3 it continues from where the last summary stopped", () => {
    const c = pickChunk(mkMsgs(40), 10);
    expect(c.from).toBe(10);
    expect(c.to).toBe(16);
    expect(c.items[0].text).toBe("m10");
  });
  it("M4 one call covers at most 40 messages", () => {
    expect(pickChunk(mkMsgs(200), 0).to).toBe(40);
  });
  it("M5 tool rows and empty replies are skipped", () => {
    const m = mkMsgs(30);
    m[1] = { r: "tool", text: "x" };
    m[2] = { r: "b", text: "   " };
    expect(pickChunk(m, 0).items.length).toBe(4);
  });
  it("M6 the summary request holds the old summary and cuts long messages", () => {
    const out = buildSummaryMessages("old facts", [{ role: "user", text: "y".repeat(1600) }]);
    expect(out[0].role).toBe("system");
    expect(out[1].text).toContain("CURRENT SUMMARY:");
    expect(out[1].text).toContain("old facts");
    expect(out[1].text).toContain("[cut]");
    expect(out[1].text).not.toContain("y".repeat(1501));
  });
  it("M7 summaryMessage is null when empty, a system message otherwise", () => {
    expect(summaryMessage("")).toBe(null);
    expect(summaryMessage(undefined)).toBe(null);
    const m = summaryMessage("we built X");
    expect(m.role).toBe("system");
    expect(m.text).toContain("we built X");
  });
  it("M8 a good run stores the summary and the new position", async () => {
    const calls = [];
    const providers = { complete: async (cfg) => { calls.push(cfg); return { text: "SUM" }; } };
    const store = { setSummary: vi.fn() };
    const r = await maybeSummarize({ sessionId: "s1", session: { msgs: mkMsgs(30), summary: "", summaryUpTo: 0 }, entry, store, providers });
    expect(r.ok).toBe(true);
    expect(store.setSummary).toHaveBeenCalledWith("s1", "SUM", 6);
    expect(calls[0].model).toBe("m");
    expect(calls[0].url).toBe("http://x/v1");
    expect(calls[0].protocol).toBe("openai");
    expect(calls[0].apiKey).toBe("k");
    expect(calls[0].messages.length).toBe(2);
  });
  it("M9 a failing model never throws, stores nothing, and the next try still works", async () => {
    const store = { setSummary: vi.fn() };
    const bad = { complete: async () => { throw new Error("boom"); } };
    const args = { sessionId: "s2", session: { msgs: mkMsgs(30) }, entry, store };
    const r = await maybeSummarize({ ...args, providers: bad });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("boom");
    expect(store.setSummary).not.toHaveBeenCalled();
    const good = { complete: async () => ({ text: "OK" }) };
    expect((await maybeSummarize({ ...args, providers: good })).ok).toBe(true);
  });
  it("M10 an empty model reply is not stored", async () => {
    const store = { setSummary: vi.fn() };
    const r = await maybeSummarize({ sessionId: "s3", session: { msgs: mkMsgs(30) }, entry, store, providers: { complete: async () => ({ text: "  " }) } });
    expect(r.ok).toBe(false);
    expect(store.setSummary).not.toHaveBeenCalled();
  });
  it("M11 only one summary per session runs at a time", async () => {
    let release;
    const gate = new Promise((res) => { release = res; });
    const providers = { complete: async () => { await gate; return { text: "SUM" }; } };
    const args = { sessionId: "s4", session: { msgs: mkMsgs(30) }, entry, store: { setSummary: vi.fn() }, providers };
    const first = maybeSummarize(args);
    const second = await maybeSummarize(args);
    expect(second.skipped).toBe("busy");
    release();
    expect((await first).ok).toBe(true);
  });
  it("M12 a huge reply is cut to 2000 characters", async () => {
    const store = { setSummary: vi.fn() };
    await maybeSummarize({ sessionId: "s5", session: { msgs: mkMsgs(30) }, entry, store, providers: { complete: async () => ({ text: "z".repeat(5000) }) } });
    expect(store.setSummary.mock.calls[0][1].length).toBe(2000);
  });
  it("M13 nothing new means no model call", async () => {
    const complete = vi.fn();
    const r = await maybeSummarize({ sessionId: "s6", session: { msgs: mkMsgs(20) }, entry, store: { setSummary: vi.fn() }, providers: { complete } });
    expect(r.skipped).toBe("nothing new");
    expect(complete).not.toHaveBeenCalled();
  });
});
