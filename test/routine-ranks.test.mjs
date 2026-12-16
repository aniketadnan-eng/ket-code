// KetCode V5 - routine rank/level system tests (vitest). Pure Node + temp dirs only.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-routine-ranks-"));
const routinePath = process.env.KET_TEST_ROUTINE || path.join(appRoot, "electron", "routine.cjs");
const { RoutineStore, DEFAULT_CONFIG, rankProgress, rankTest } = require(routinePath);

const fixedNow = () => new Date(2026, 11, 8, 10, 0, 0); // Tue 2026-12-08 10:00 local

describe("routine rank/level system (Patch D2)", () => {
  it("1) fresh store starts at E Lv 0 with rankSince=null and counts the whole ledger", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    expect(store.cfg.version).toBe(5);
    expect(store.cfg.rankId).toBe("E");
    expect(store.cfg.rankSince).toBeNull();
    const s0 = store.snapshot();
    expect(s0.rank).toBe("E");
    expect(s0.level).toBe(0);
    expect(s0.xpIntoLevel).toBe(0);
    expect(s0.xpForNext).toBe(280);
    expect(s0.locked).toBe(false);

    const t = store.addTask({ title: "Study", category: "study", xp: 300 });
    store.doneTask(t.id);
    const s1 = store.snapshot();
    expect(s1.rank).toBe("E");
    expect(s1.level).toBe(1);
    expect(s1.xpIntoLevel).toBe(20);
    expect(s1.rankXp).toBe(300);
    expect(s1.lifetimeXp).toBe(300);
    expect(s1.totalXp).toBe(300);
  });

  it("2) migration from version 4 sets E Lv 0 with 0 progress while totalXp stays and demeritsEnabled is preserved", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "routine-config.json"), JSON.stringify({
      version: 4,
      demeritsEnabled: false,
    }), "utf8");
    fs.writeFileSync(path.join(dir, "routine.json"), JSON.stringify({
      tasks: [],
      template: [],
      ledger: [{ date: "2026-12-01", amount: 760, why: "old", ts: new Date(2026, 11, 1, 10, 0, 0).getTime() }],
      fired: {},
      nags: {},
      seedVersion: 3,
    }), "utf8");

    const store = new RoutineStore(dir, { now: fixedNow });
    expect(store.cfg.version).toBe(5);
    expect(store.cfg.rankId).toBe("E");
    expect(typeof store.cfg.rankSince).toBe("number");
    expect(store.cfg.demeritsEnabled).toBe(false);

    const s = store.snapshot();
    expect(s.rank).toBe("E");
    expect(s.level).toBe(0);
    expect(s.xpIntoLevel).toBe(0);
    expect(s.rankXp).toBe(0);
    expect(s.totalXp).toBe(760);
    expect(s.lifetimeXp).toBe(760);
  });

  it("3) level counting per rank, cap, no carry-over, and lock at full bar", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    // Rank E: 5 levels * 280 = 1400 cap (add multiple tasks since addTask clamps xp)
    for (let i = 0; i < 4; i++) {
      const t = store.addTask({ title: `Big${i}`, category: "exam", xp: 400 });
      store.doneTask(t.id);
    }
    const s = store.snapshot();
    expect(s.rank).toBe("E");
    expect(s.level).toBe(5);
    expect(s.rankXp).toBe(1400);
    expect(s.xpIntoLevel).toBe(280);
    expect(s.xpForNext).toBe(280);
    expect(s.locked).toBe(true);
    expect(s.lifetimeXp).toBe(1600);
  });

  it("4) rank test fail stays locked with a reason; rank test pass moves to D at Lv 0", () => {
    const dir = tmp();
    let curNow = fixedNow().getTime();
    const store = new RoutineStore(dir, { now: () => new Date(curNow) });
    // Yesterday: 2 planned tasks, 1 done, 1 not done => 50% < 80%
    const y1 = store.addTask({ title: "Y1", date: "2026-12-07", category: "study", xp: 30 });
    store.doneTask(y1.id);
    const y2 = store.addTask({ title: "Y2", date: "2026-12-07", category: "study", xp: 30 });
    // Fill E bar to 1400
    for (let i = 0; i < 5; i++) {
      const fill = store.addTask({ title: `Fill${i}`, date: "2026-12-08", category: "exam", xp: 280 });
      store.doneTask(fill.id);
    }

    const sFail = store.snapshot();
    expect(sFail.rank).toBe("E");
    expect(sFail.locked).toBe(true);
    expect(sFail.rankTest.passed).toBe(false);
    expect(sFail.rankTest.planned).toBe(2);
    expect(sFail.rankTest.done).toBe(1);
    expect(sFail.rankTest.pct).toBe(0.5);
    expect(sFail.rankTest.needed).toBe(0.8);

    // Complete Y2 => 2/2 = 100% >= 80% => next snapshot (at t+1s) promotes to D at Lv 0
    store.doneTask(y2.id);
    curNow += 1000;
    const sPass = store.snapshot();
    expect(sPass.rank).toBe("D");
    expect(sPass.level).toBe(0);
    expect(sPass.rankXp).toBe(0);
    expect(sPass.xpForNext).toBe(300);
    expect(sPass.locked).toBe(false);
    expect(store.cfg.rankId).toBe("D");
    expect(store.cfg.rankSince).toBe(curNow);
  });

  it("5) rank test window starts at rankSince (ignores tasks before rankSince)", () => {
    const cfg = {
      ...DEFAULT_CONFIG,
      rankId: "E",
      rankSince: new Date(2026, 11, 5, 10, 0, 0).getTime(),
    };
    const tasks = [
      { date: "2026-12-04", category: "study", done: false }, // before rankSince -> ignored
      { date: "2026-12-05", category: "study", done: true },  // on rankSince -> counted
      { date: "2026-12-06", category: "break", done: false }, // break -> ignored
      { date: "2026-12-08", category: "study", done: false }, // today (< today) -> ignored
    ];
    const rt = rankTest(cfg, tasks, "2026-12-08");
    expect(rt.planned).toBe(1);
    expect(rt.done).toBe(1);
    expect(rt.pct).toBe(1);
    expect(rt.passed).toBe(true);
  });

  it("6) per-rank penalty multiplier (E 1.6, D 2, S 5) and floor still holds", () => {
    // E: 1.6x
    const sE = new RoutineStore(tmp(), { now: fixedNow });
    const seedE = sE.addTask({ title: "Seed", category: "study", xp: 100 });
    sE.doneTask(seedE.id);
    const failE = sE.addTask({ title: "FailE", category: "workout", xp: 40 });
    expect(sE.failTask(failE.id).penalty).toBe(-64);

    // D: 2x
    const sD = new RoutineStore(tmp(), { now: fixedNow });
    sD.setConfig({ rankId: "D" });
    const seedD = sD.addTask({ title: "Seed", category: "study", xp: 100 });
    sD.doneTask(seedD.id);
    const failD = sD.addTask({ title: "FailD", category: "workout", xp: 40 });
    expect(sD.failTask(failD.id).penalty).toBe(-80);

    // S: 5x, capped by xpIntoLevel (floor)
    const sS = new RoutineStore(tmp(), { now: fixedNow });
    sS.setConfig({ rankId: "S" });
    const seedS = sS.addTask({ title: "Seed", category: "study", xp: 520 }); // Lv 1 (500) + 20 into level
    sS.doneTask(seedS.id);
    const failS = sS.addTask({ title: "FailS", category: "workout", xp: 40 }); // 40*5=200, capped at 20
    expect(sS.failTask(failS.id).penalty).toBe(-20);
    expect(sS.snapshot().level).toBe(1);
    expect(sS.snapshot().xpIntoLevel).toBe(0);
  });

  it("7) undoDone still works and snapshot keeps existing fields + adds new fields", () => {
    const store = new RoutineStore(tmp(), { now: fixedNow });
    const t = store.addTask({ title: "Task", category: "study", xp: 50 });
    store.doneTask(t.id);
    expect(store.snapshot().rankXp).toBe(50);
    store.undoDone(t.id);
    const s = store.snapshot();
    expect(s.rankXp).toBe(0);
    expect(s.totalXp).toBe(0);
    for (const k of ["rank", "level", "xpIntoLevel", "xpForNext", "totalXp", "locked", "rankTest", "rankXp", "lifetimeXp"]) {
      expect(s).toHaveProperty(k);
    }
  });
});
