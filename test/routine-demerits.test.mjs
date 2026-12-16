// KetCode V5 - routine demerits, floor, migration, and failed-as-open tests (vitest). Pure Node + temp dirs only.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-routine-demerits-"));
const routinePath = process.env.KET_TEST_ROUTINE || path.join(appRoot, "electron", "routine.cjs");
const { RoutineStore, DEFAULT_CONFIG } = require(routinePath);

const fixedNow = () => new Date(2026, 11, 8, 10, 0, 0); // Tue 2026-12-08 10:00 local

describe("routine demerits and failed-task handling", () => {
  it("1) demerits on, enough XP into the level: failing a 40 XP task writes a -64 ledger entry", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    const seed = store.addTask({ title: "Seed XP", category: "study", xp: 100 });
    store.doneTask(seed.id);
    const t = store.addTask({ title: "Target 40", category: "workout", xp: 40 });
    const res = store.failTask(t.id);
    expect(res.ok).toBe(true);
    expect(res.penalty).toBe(-64);
    const entry = store.data.ledger.find((e) => e.taskId === t.id);
    expect(entry).toBeDefined();
    expect(entry.amount).toBe(-64);
    expect(store.totalXp()).toBe(36);
  });

  it("2) floor: xpIntoLevel is 10, failing a 40 XP task writes exactly -10 and level does not drop", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    store.setConfig({ rankTable: { E: { levels: 5, xpPerLevel: 62.5, penaltyMult: 1.6, testDays: 14 } } });
    // Level 1 requires 125 XP (100 + 25*1). 135 XP => Level 2 with xpIntoLevel = 10.
    const seed = store.addTask({ title: "Seed L2", category: "study", xp: 135 });
    store.doneTask(seed.id);
    expect(store.snapshot().level).toBe(2);
    expect(store.snapshot().xpIntoLevel).toBe(10);

    const t = store.addTask({ title: "Target 40", category: "workout", xp: 40 });
    const res = store.failTask(t.id);
    expect(res.ok).toBe(true);
    expect(res.penalty).toBe(-10);
    const entry = store.data.ledger.find((e) => e.taskId === t.id);
    expect(entry.amount).toBe(-10);
    expect(store.snapshot().level).toBe(2);
    expect(store.totalXp()).toBe(125);
  });

  it("3) xpIntoLevel 0: no ledger entry, total unchanged", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    store.setConfig({ rankTable: { E: { levels: 5, xpPerLevel: 62.5, penaltyMult: 1.6, testDays: 14 } } });
    const seed = store.addTask({ title: "Exact L2", category: "study", xp: 125 });
    store.doneTask(seed.id);
    expect(store.snapshot().level).toBe(2);
    expect(store.snapshot().xpIntoLevel).toBe(0);

    const t = store.addTask({ title: "Target 40", category: "workout", xp: 40 });
    const beforeLen = store.data.ledger.length;
    const res = store.failTask(t.id);
    expect(res.ok).toBe(true);
    expect(res.penalty).toBe(0);
    expect(store.data.ledger.length).toBe(beforeLen);
    expect(store.totalXp()).toBe(125);
  });

  it("4) demeritsEnabled false in config: no penalty (old behaviour)", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    store.setConfig({ demeritsEnabled: false });
    const seed = store.addTask({ title: "Seed XP", category: "study", xp: 100 });
    store.doneTask(seed.id);
    const t = store.addTask({ title: "Target 40", category: "workout", xp: 40 });
    const res = store.failTask(t.id);
    expect(res.ok).toBe(true);
    expect(res.penalty).toBe(0);
    expect(store.totalXp()).toBe(100);
  });

  it("5) a fresh store has demeritsEnabled true", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    expect(store.getConfig().demeritsEnabled).toBe(true);
  });

  it("6) migration: saved {version: old, demeritsEnabled: false} becomes true once; saved at new version with false stays false", () => {
    const dirOld = tmp();
    fs.writeFileSync(path.join(dirOld, "routine-config.json"), JSON.stringify({ version: 2, demeritsEnabled: false }), "utf8");
    const sOld = new RoutineStore(dirOld, { now: fixedNow });
    expect(sOld.getConfig().demeritsEnabled).toBe(true);
    expect(sOld.getConfig().version).toBe(DEFAULT_CONFIG.version);

    const dirNew = tmp();
    fs.writeFileSync(path.join(dirNew, "routine-config.json"), JSON.stringify({ version: DEFAULT_CONFIG.version, demeritsEnabled: false }), "utf8");
    const sNew = new RoutineStore(dirNew, { now: fixedNow });
    expect(sNew.getConfig().demeritsEnabled).toBe(false);
  });

  it("7) mostImportant never returns a failed task", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    store.endSample();
    const t = store.addTask({ title: "Failed Exam", category: "exam", xp: 60, priority: 3 });
    store.failTask(t.id);
    const top = store.mostImportant(store.tasksOn("2026-12-08"), 10 * 60);
    expect(top?.id).not.toBe(t.id);
  });

  it("8) snapshot: failed task in current window is not now slot, and failed future-start task is not in next", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    store.endSample();
    const tNow = store.addTask({ title: "Now Slot", time: "9:45 AM", duration_min: 60, category: "study", xp: 30 });
    const tNext = store.addTask({ title: "Next Slot", time: "11:00 AM", duration_min: 60, category: "study", xp: 30 });
    const before = store.snapshot();
    expect(before.now?.taskId).toBe(tNow.id);
    expect(before.next?.taskId).toBe(tNext.id);
    store.failTask(tNow.id);
    store.failTask(tNext.id);
    const snap = store.snapshot();
    expect(snap.now?.taskId).not.toBe(tNow.id);
    expect(snap.next?.taskId).not.toBe(tNext.id);
  });

  it("9) failing the same task twice charges once", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    const seed = store.addTask({ title: "Seed XP", category: "study", xp: 100 });
    store.doneTask(seed.id);
    const t = store.addTask({ title: "Target 40", category: "workout", xp: 40 });
    const r1 = store.failTask(t.id);
    const r2 = store.failTask(t.id);
    expect(r1.ok).toBe(true);
    expect(r1.penalty).toBe(-64);
    expect(r2.ok).toBe(false);
    expect(store.totalXp()).toBe(36);
  });
});
