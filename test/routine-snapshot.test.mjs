// KetCode V5 - routine snapshot additive fields tests (vitest). Pure Node + temp dirs only.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-routine-snap-"));
const routinePath = process.env.KET_TEST_ROUTINE || path.join(appRoot, "electron", "routine.cjs");
const { RoutineStore } = require(routinePath);

const fixedNow = () => new Date(2026, 11, 8, 10, 0, 0); // Tue 2026-12-08 10:00 local

describe("routine snapshot additive fields", () => {
  it("S1: untouched task has failed:false in agenda; after failTask(id) it has failed:true and tasksFailed counts it", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    const t = store.addTask({ title: "Snap test task", category: "study", xp: 20 });
    const before = store.snapshot();
    const itemBefore = before.agenda.find((a) => a.id === t.id);
    expect(itemBefore).toBeDefined();
    expect(itemBefore.failed).toBe(false);
    expect(before.tasksFailed).toBe(0);

    const res = store.failTask(t.id);
    expect(res.ok).toBe(true);
    const after = store.snapshot();
    const itemAfter = after.agenda.find((a) => a.id === t.id);
    expect(itemAfter.failed).toBe(true);
    expect(after.tasksFailed).toBe(1);
  });

  it("S2: failTask gives no XP change when demerits are off (totalXp unchanged)", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    const t = store.addTask({ title: "No demerit task", category: "study", xp: 25 });
    const xpBefore = store.snapshot().totalXp;
    const res = store.failTask(t.id);
    expect(res.ok).toBe(true);
    expect(store.snapshot().totalXp).toBe(xpBefore);
  });

  it("S3: xpByCategory: complete one workout task and one study task, each category gets its own XP and xpUnattributed is 0", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    const w = store.addTask({ title: "Run", category: "workout", xp: 30 });
    const s = store.addTask({ title: "Read", category: "study", xp: 45 });
    expect(store.doneTask(w.id).ok).toBe(true);
    expect(store.doneTask(s.id).ok).toBe(true);

    const snap = store.snapshot();
    expect(snap.xpByCategory).toEqual({
      class: 0,
      study: 45,
      workout: 30,
      review: 0,
      exam: 0,
      break: 0,
      other: 0,
    });
    expect(snap.xpUnattributed).toBe(0);
  });

  it("S4: a done task whose XP is partial (doneTask with partial 0.5) counts the awarded amount, not the full xp", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    const t = store.addTask({ title: "Half study", category: "study", xp: 40 });
    const res = store.doneTask(t.id, { partial: 0.5 });
    expect(res.ok).toBe(true);

    const snap = store.snapshot();
    expect(snap.xpByCategory.study).toBe(20);
    expect(snap.xpUnattributed).toBe(0);
  });

  it("S5: a ledger entry with no taskId shows up only in xpUnattributed", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    const t = store.addTask({ title: "Workout", category: "workout", xp: 20 });
    expect(store.doneTask(t.id).ok).toBe(true);
    store.data.ledger.push({ date: "2026-12-08", amount: 15, why: "bonus" });

    const snap = store.snapshot();
    expect(snap.xpByCategory.workout).toBe(20);
    expect(snap.xpUnattributed).toBe(15);
    expect(snap.totalXp).toBe(35);
  });

  it("S6: every field the snapshot had before is still present", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    const snap = store.snapshot();
    const expectedKeys = [
      "rank", "level", "xpIntoLevel", "xpForNext", "totalXp",
      "streak", "streakAtRisk", "xpToday", "xpGoalToday",
      "tasksDone", "tasksTotal", "agendaDone", "mostImportantId",
      "now", "next", "proposal", "sample", "week", "template", "days", "config",
    ];
    for (const k of expectedKeys) {
      expect(snap).toHaveProperty(k);
    }
  });

  it("S7: sum of xpByCategory plus xpUnattributed equals totalXp", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    const t1 = store.addTask({ title: "Exam prep", category: "exam", xp: 50 });
    const t2 = store.addTask({ title: "Review", category: "review", xp: 15 });
    expect(store.doneTask(t1.id).ok).toBe(true);
    expect(store.doneTask(t2.id).ok).toBe(true);
    store.data.ledger.push({ date: "2026-12-08", amount: 12, why: "manual" });

    const snap = store.snapshot();
    const catSum = Object.values(snap.xpByCategory).reduce((a, b) => a + b, 0);
    expect(catSum + snap.xpUnattributed).toBe(snap.totalXp);
  });
});
