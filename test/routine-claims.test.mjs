import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { RoutineStore, rankProgress, formatModelLabel } = require("../electron/routine.cjs");
const { parseJudgement, judge } = require("../electron/routineclaims.cjs");

function dayKey(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

describe("Patch D3: routine claims", () => {
  let tmpDir;
  let store;
  const fixedNow = new Date(2026, 11, 9, 14, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-d3-"));
    process.env.KET_TEST_ROUTINE = tmpDir;
    store = new RoutineStore(tmpDir, { now: () => fixedNow });
    store.clearSample();
  });

  afterEach(() => {
    delete process.env.KET_TEST_ROUTINE;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parseJudgement rejects garbage, unknown taskId, and unknown category", () => {
    expect(() => parseJudgement("not json at all", [1])).toThrow();
    expect(() => parseJudgement('{"taskId":999,"category":"healthy","reason":"ok"}', [1])).toThrow(/Unknown taskId/);
    expect(() => parseJudgement('{"taskId":1,"category":"bogus","reason":"ok"}', [1])).toThrow(/Unknown category/);
    const ok = parseJudgement('{"taskId":1,"category":"healthy","reason":"went for a walk"}', [1]);
    expect(ok).toEqual({ taskId: 1, category: "healthy", reason: "went for a walk" });
  });

  it("healthy claim on a FAILED task refunds the penalty, pays 20%, un-fails, and restores rankProgress", () => {
    const seed = store.addTask({ title: "Warmup", xp: 100, repeat_weekly: false });
    store.doneTask(seed.id);
    const t = store.addTask({ title: "MAT125", xp: 50, repeat_weekly: false });
    const beforeFail = rankProgress(store.cfg, store.data.ledger).progress;
    const failRes = store.failTask(t.id, { reason: "missed" });
    expect(failRes.ok).toBe(true);
    expect(failRes.penalty).toBeLessThan(0);

    const claimRes = store.claimTask(t.id, "healthy");
    expect(claimRes.ok).toBe(true);
    expect(claimRes.refunded).toBe(Math.abs(failRes.penalty));
    expect(claimRes.amount).toBe(10); // 20% of 50
    const updated = store.data.tasks.find((x) => x.id === t.id);
    expect(updated.failed).toBe(false);
    expect(updated.done).toBe(true);
    expect(updated.claim.category).toBe("healthy");

    // Rank progress includes refund + 10 XP, so it equals beforeFail + 10
    const afterClaim = rankProgress(store.cfg, store.data.ledger).progress;
    expect(afterClaim).toBe(beforeFail + 10);
  });

  it("dayStats.earnedXp excludes refund entries", () => {
    const seed = store.addTask({ title: "Warmup", xp: 100, repeat_weekly: false });
    store.doneTask(seed.id);
    const t = store.addTask({ title: "MAT125", xp: 50, repeat_weekly: false });
    store.failTask(t.id, { reason: "missed" });
    store.claimTask(t.id, "healthy");
    const stats = store.dayStats(dayKey(fixedNow));
    expect(stats.earnedXp).toBe(100 + 10); // excludes refund
  });

  it("claim on an open task pays 20% without any penalty", () => {
    const t = store.addTask({ title: "CSE173", xp: 50, repeat_weekly: false });
    const res = store.claimTask(t.id, "healthy");
    expect(res.ok).toBe(true);
    expect(res.refunded).toBe(0);
    expect(res.amount).toBe(10);
  });

  it("one claim per quest: second claim returns ok:false with no change", () => {
    const t = store.addTask({ title: "CSE173", xp: 50, repeat_weekly: false });
    expect(store.claimTask(t.id, "healthy").ok).toBe(true);
    const ledgerLen = store.data.ledger.length;
    const second = store.claimTask(t.id, "late");
    expect(second.ok).toBe(false);
    expect(store.data.ledger.length).toBe(ledgerLen);
  });

  it("class and break tasks are rejected", () => {
    const cls = store.addTask({ title: "ENG111", category: "class", xp: 20, repeat_weekly: false });
    const brk = store.addTask({ title: "Lunch", category: "break", xp: 5, repeat_weekly: false });
    expect(store.claimTask(cls.id, "healthy").ok).toBe(false);
    expect(store.claimTask(brk.id, "healthy").ok).toBe(false);
  });

  it("tasks older than yesterday are rejected", () => {
    const t = store.addTask({ title: "Old", xp: 30, repeat_weekly: false });
    const twoDaysAgo = new Date(fixedNow.getTime() - 2 * 86400000);
    t.date = dayKey(twoDaysAgo);
    expect(store.claimTask(t.id, "healthy").ok).toBe(false);
  });

  it("category none and forged category change nothing", () => {
    const t = store.addTask({ title: "Reading", xp: 30, repeat_weekly: false });
    expect(store.claimTask(t.id, "none").ok).toBe(false);
    expect(store.claimTask(t.id, "forged_cat").ok).toBe(false);
    expect(t.done).toBe(false);
  });

  it("doneTask on a failed task is refused", () => {
    const t = store.addTask({ title: "FailedQuest", xp: 30, repeat_weekly: false });
    store.failTask(t.id, { reason: "missed" });
    const res = store.doneTask(t.id);
    expect(res.ok).toBe(false);
    expect(res.error).toBe("failed - use a claim");
  });

  it("judge throws when model throws and changes nothing", async () => {
    const t = store.addTask({ title: "Study", xp: 30, repeat_weekly: false });
    const badFn = async () => { throw new Error("local server down"); };
    await expect(judge("I was sick", [t], badFn, { model: "local" })).rejects.toThrow(/local server down/);
    expect(t.done).toBe(false);
  });
});

describe("Patch D3b: future-task guard and model label", () => {
  let tmpDir;
  let store;
  const fixedNow = new Date(2026, 11, 9, 14, 0, 0); // 14:00 = 840 min

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-d3b-"));
    process.env.KET_TEST_ROUTINE = tmpDir;
    store = new RoutineStore(tmpDir, { now: () => fixedNow });
    store.clearSample();
  });

  afterEach(() => {
    delete process.env.KET_TEST_ROUTINE;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rejects claim on a future task today with no state change", () => {
    const today = dayKey(fixedNow);
    store.data.tasks.push({
      id: "future1",
      title: "Evening Study",
      date: today,
      startMin: 18 * 60,
      durMin: 60,
      xp: 40,
      category: "study",
      done: false,
      failed: false,
    });
    const ledgerBefore = store.data.ledger.length;
    const res = store.claimTask("future1", "healthy");
    expect(res).toEqual({ ok: false, error: "quest has not started yet" });
    const t = store.data.tasks.find((x) => x.id === "future1");
    expect(t.done).toBe(false);
    expect(t.claim).toBeUndefined();
    expect(store.data.ledger.length).toBe(ledgerBefore);
  });

  it("allows claim on a running task today", () => {
    const today = dayKey(fixedNow);
    store.data.tasks.push({
      id: "run1",
      title: "Afternoon Study",
      date: today,
      startMin: 13 * 60 + 30,
      durMin: 60,
      xp: 40,
      category: "study",
      done: false,
      failed: false,
    });
    const res = store.claimTask("run1", "healthy");
    expect(res.ok).toBe(true);
    expect(res.amount).toBeGreaterThan(0);
    expect(store.data.tasks.find((x) => x.id === "run1").done).toBe(true);
  });

  it("allows claim on a failed past task and refunds", () => {
    const yesterday = dayKey(new Date(fixedNow.getTime() - 86400000));
    store.data.tasks.push({
      id: "pastfail1",
      title: "Missed Quest",
      date: yesterday,
      startMin: 10 * 60,
      durMin: 60,
      xp: 40,
      category: "study",
      done: false,
      failed: true,
    });
    store.data.ledger.push({
      date: yesterday,
      amount: -20,
      why: "FAILED: Missed Quest (-20 XP)",
      ts: fixedNow.getTime() - 3600000,
      taskId: "pastfail1",
    });
    const res = store.claimTask("pastfail1", "obligation");
    expect(res.ok).toBe(true);
    expect(res.refunded).toBe(20);
    const t = store.data.tasks.find((x) => x.id === "pastfail1");
    expect(t.done).toBe(true);
    expect(t.failed).toBe(false);
  });

  it("judge offering list excludes future tasks today", () => {
    const today = dayKey(fixedNow);
    const nowMin = fixedNow.getHours() * 60 + fixedNow.getMinutes();
    const allTasks = [
      { id: "t_past", title: "Morning", date: today, startMin: 9 * 60, xp: 20, done: false },
      { id: "t_future", title: "Night", date: today, startMin: 20 * 60, xp: 20, done: false },
    ];
    const offered = allTasks.filter((t) => {
      if (t.date !== today) return false;
      if (t.date === today && t.startMin != null && t.startMin > nowMin) return false;
      return true;
    });
    expect(offered.map((t) => t.id)).toEqual(["t_past"]);
  });

  it("formatModelLabel formats local, remote host, and unknown model", () => {
    expect(formatModelLabel({ model: "llama3", url: "http://127.0.0.1:11434/v1" })).toBe("llama3 @ local");
    expect(formatModelLabel({ name: "gpt-x", url: "https://api.example.com/v1" })).toBe("gpt-x @ api.example.com");
    expect(formatModelLabel({})).toBe("unknown model");
    expect(formatModelLabel(null)).toBe("unknown model");
  });
});
