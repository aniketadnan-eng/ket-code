// KetCode V5 - routine rank/level system tests (Patch D2b). Pure Node + temp dirs only.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-routine-ranks2-"));
const routinePath = process.env.KET_TEST_ROUTINE || path.join(appRoot, "electron", "routine.cjs");
const { RoutineStore, rankProgress, rankTest } = require(routinePath);

const fixedNow = () => new Date(2026, 11, 8, 10, 0, 0); // Tue 2026-12-08 10:00 local

describe("routine rank/level system (Patch D2b)", () => {
  it("1) miss while locked drops progress by exact penalty, unlocks, and floors at (levels-1)*xpPerLevel", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    // Fill E to cap (5 * 280 = 1400) using 5 tasks of 280 XP each
    for (let i = 0; i < 5; i++) {
      const t = store.addTask({ title: `Big study ${i}`, category: "study", xp: 280 });
      store.doneTask(t.id);
    }
    let s = store.snapshot();
    expect(s.rank).toBe("E");
    expect(s.level).toBe(5);
    expect(s.xpIntoLevel).toBe(280);
    expect(s.rankXp).toBe(1400);
    expect(s.locked).toBe(true);

    // Fail a 100 XP quest while locked -> penalty = round(100 * 1.6) = 160
    const tMiss = store.addTask({ title: "Missed quest", category: "study", xp: 100 });
    store.failTask(tMiss.id);
    s = store.snapshot();
    expect(s.locked).toBe(false);
    expect(s.rankXp).toBe(1240); // 1400 - 160
    expect(s.level).toBe(4);
    expect(s.xpIntoLevel).toBe(120); // 1240 - 1120
    expect(s.lifetimeXp).toBe(1240);

    // Refilling re-locks
    const tRefill = store.addTask({ title: "Refill", category: "study", xp: 200 });
    store.doneTask(tRefill.id);
    s = store.snapshot();
    expect(s.rankXp).toBe(1400);
    expect(s.locked).toBe(true);

    // Fail a huge quest while locked -> penalty capped at xpPerLevel (280), floor is (5-1)*280 = 1120
    const tHuge = store.addTask({ title: "Huge miss", category: "study", xp: 500 });
    store.failTask(tHuge.id);
    s = store.snapshot();
    expect(s.locked).toBe(false);
    expect(s.rankXp).toBe(1120);
    expect(s.level).toBe(4);
    expect(s.xpIntoLevel).toBe(0);
    // Lifetime XP / ledger sum drops by the recorded penalty (280)
    const ledgerSum = store.data.ledger.reduce((acc, e) => acc + e.amount, 0);
    expect(s.lifetimeXp).toBe(ledgerSum);
    expect(ledgerSum).toBe(1400 - 160 + 200 - 280);
  });

  it("2) rankTest ignores uncompleted classes while study misses lower pct", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    const cfg = store.cfg;
    const today = "2026-12-08";
    const tasksWithClasses = [
      { id: "1", date: "2026-12-07", category: "study", done: true },
      { id: "2", date: "2026-12-07", category: "study", done: true },
      { id: "3", date: "2026-12-07", category: "class", done: false },
      { id: "4", date: "2026-12-07", category: "class", done: false },
    ];
    const rtClass = rankTest(cfg, tasksWithClasses, today);
    expect(rtClass.planned).toBe(2);
    expect(rtClass.done).toBe(2);
    expect(rtClass.pct).toBe(1);
    expect(rtClass.passed).toBe(true);

    // Control: same missed quests in category "study" DO lower pct
    const tasksWithStudyMisses = [
      { id: "1", date: "2026-12-07", category: "study", done: true },
      { id: "2", date: "2026-12-07", category: "study", done: true },
      { id: "3", date: "2026-12-07", category: "study", done: false },
      { id: "4", date: "2026-12-07", category: "study", done: false },
    ];
    const rtStudy = rankTest(cfg, tasksWithStudyMisses, today);
    expect(rtStudy.planned).toBe(4);
    expect(rtStudy.done).toBe(2);
    expect(rtStudy.pct).toBe(0.5);
    expect(rtStudy.passed).toBe(false);

    // Only-classes planned gives planned=0 and passed=false
    const onlyClasses = [
      { id: "5", date: "2026-12-07", category: "class", done: true },
      { id: "6", date: "2026-12-07", category: "class", done: false },
    ];
    const rtOnlyClass = rankTest(cfg, onlyClasses, today);
    expect(rtOnlyClass.planned).toBe(0);
    expect(rtOnlyClass.passed).toBe(false);
  });

  it("3) rank-up never fires while not locked, and pass moves E to D at Lv 0", () => {
    let nowMs = fixedNow().getTime();
    const store = new RoutineStore(tmp(), { now: () => new Date(nowMs) });
    // Add passing study task yesterday
    store.data.tasks.push({
      id: "y1",
      date: "2026-12-07",
      title: "Yesterday study",
      category: "study",
      xp: 50,
      done: true,
    });
    // Not locked yet -> no rank-up
    for (let i = 0; i < 4; i++) {
      const t = store.addTask({ title: `Partial ${i}`, category: "study", xp: 250 });
      store.doneTask(t.id);
    }
    let s = store.snapshot();
    expect(s.locked).toBe(false);
    expect(s.rank).toBe("E");

    // Advance clock so rankSince is strictly after earlier entries, then fill to cap -> auto rank-up to D Lv 0
    for (let i = 0; i < 2; i++) {
      nowMs += 1000;
      const t = store.addTask({ title: `Cap ${i}`, category: "study", xp: 200 });
      store.doneTask(t.id);
    }
    s = store.snapshot();
    expect(s.rank).toBe("D");
    expect(s.level).toBe(0);
    expect(s.locked).toBe(false);
    expect(s.rankTest.passed).toBe(true);
  });
});
