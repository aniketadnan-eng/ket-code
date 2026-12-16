// KetCode V5 - routine restart & dedupe tests (vitest). Pure Node + temp dirs only.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-routine-test-"));
const routinePath = process.env.KET_TEST_ROUTINE || path.join(appRoot, "electron", "routine.cjs");
const { RoutineStore } = require(routinePath);

const fixedNow = () => new Date(2026, 11, 8, 10, 0, 0); // Tue 2026-12-08 10:00 local
const todayKey = "2026-12-08";

describe("routine restart persistence and deduplication", () => {
  it("T1: reloading RoutineStore keeps seedVersion=3, template ids, and today task count", () => {
    const dir = tmp();
    const s1 = new RoutineStore(dir, { now: fixedNow });
    const ids1 = s1.data.template.map((s) => s.id);
    const count1 = s1.tasksOn(todayKey).length;
    expect(s1.data.seedVersion).toBe(3);

    const s2 = new RoutineStore(dir, { now: fixedNow });
    expect(s2.data.seedVersion).toBe(3);
    expect(s2.data.template.map((s) => s.id)).toEqual(ids1);
    expect(s2.tasksOn(todayKey).length).toBe(count1);
  });

  it("T2: done task is not re-spawned across 3 reloads; one task per (title, startMin)", () => {
    const dir = tmp();
    const s1 = new RoutineStore(dir, { now: fixedNow });
    const first = s1.tasksOn(todayKey)[0];
    expect(s1.doneTask(first.id).ok).toBe(true);

    let last = s1;
    for (let i = 0; i < 3; i += 1) {
      last = new RoutineStore(dir, { now: fixedNow });
    }
    const tasks = last.tasksOn(todayKey);
    const keys = tasks.map((t) => `${t.title}@@${t.startMin}`);
    expect(new Set(keys).size).toBe(tasks.length);
    const matching = tasks.filter((t) => t.title === first.title && t.startMin === first.startMin);
    expect(matching.length).toBe(1);
    expect(matching[0].done).toBe(true);
  });

  it("T3: real-shaped routine.json (25 slots, old-seed tasks, 1 failed) does not grow over 3 reloads", () => {
    const dir = tmp();
    const seedStore = new RoutineStore(tmp(), { now: fixedNow });
    const template25 = seedStore.data.template.map((s, idx) => ({ ...s, id: `t_old_${idx + 1}` }));
    expect(template25.length).toBe(25);

    const tueSlots = template25.filter((s) => s.day === 2);
    const initialTasks = [
      {
        id: 1,
        title: tueSlots[0].title,
        date: todayKey,
        startMin: tueSlots[0].startMin,
        durMin: tueSlots[0].durMin,
        xp: tueSlots[0].xp,
        category: tueSlots[0].category,
        priority: tueSlots[0].priority,
        done: true,
        doneAt: fixedNow().getTime() - 10000,
        partial: 0,
        templateId: "stale-seed-id-1",
      },
      {
        id: 2,
        title: tueSlots[1].title,
        date: todayKey,
        startMin: tueSlots[1].startMin,
        durMin: tueSlots[1].durMin,
        xp: tueSlots[1].xp,
        category: tueSlots[1].category,
        priority: tueSlots[1].priority,
        done: false,
        failed: true,
        doneAt: fixedNow().getTime() - 5000,
        partial: 0,
        templateId: "stale-seed-id-2",
      },
    ];

    fs.writeFileSync(
      path.join(dir, "routine.json"),
      JSON.stringify({
        version: 3,
        sample: false,
        seedVersion: 3,
        tasks: initialTasks,
        template: template25,
        history: {},
        proposal: null,
        fired: {},
        nags: {},
        extensions: {},
        ledger: [],
      }),
      "utf8"
    );

    const s1 = new RoutineStore(dir, { now: fixedNow });
    const count1 = s1.tasksOn(todayKey).length;
    expect(count1).toBe(tueSlots.length);
    const s2 = new RoutineStore(dir, { now: fixedNow });
    const s3 = new RoutineStore(dir, { now: fixedNow });
    expect(s2.tasksOn(todayKey).length).toBe(count1);
    expect(s3.tasksOn(todayKey).length).toBe(count1);
    expect(s3.data.version).toBe(3);
    expect(s3.data.seedVersion).toBe(3);
  });

  it("T4: stale templateId on existing task with same title+date+startMin prevents duplicate in materializeDay", () => {
    const dir = tmp();
    const s1 = new RoutineStore(dir, { now: fixedNow });
    const target = s1.tasksOn(todayKey)[0];
    const before = s1.tasksOn(todayKey).length;
    target.templateId = "stale-template-id";
    const changed = s1.materializeDay(todayKey);
    expect(changed).toBe(false);
    expect(s1.tasksOn(todayKey).length).toBe(before);
  });

  it("T5: ENG111, MAT125, and CSE173 each materialize both class and evening study slots on their days", () => {
    const cases = [
      { title: "ENG111", now: () => new Date(2026, 11, 9, 8, 0, 0), key: "2026-12-09", times: [580, 1260] },
      { title: "MAT125", now: () => new Date(2026, 11, 5, 8, 0, 0), key: "2026-12-05", times: [680, 1200] },
      { title: "CSE173", now: () => new Date(2026, 11, 6, 8, 0, 0), key: "2026-12-06", times: [780, 1200] },
    ];
    for (const c of cases) {
      const store = new RoutineStore(tmp(), { now: c.now });
      const matching = store.tasksOn(c.key).filter((t) => t.title === c.title);
      expect(matching.map((t) => t.startMin).sort((a, b) => a - b)).toEqual(c.times);
    }
  });

  it("T6: extensions and fired survive a reload", () => {
    const dir = tmp();
    const s1 = new RoutineStore(dir, { now: fixedNow });
    const task = s1.tasksOn(todayKey)[0];
    expect(s1.extendTask(task.id, 15).ok).toBe(true);
    const firedKey = `${todayKey}:${task.id}:pre`;
    s1.markFired(firedKey);

    const s2 = new RoutineStore(dir, { now: fixedNow });
    expect(s2.data.extensions[task.id]).toBe(15);
    expect(s2.wasFired(firedKey)).toBe(true);
  });
});
