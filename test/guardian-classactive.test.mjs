import { describe, expect, it } from "vitest";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const req = (m) => require(path.join(appRoot, "electron", m));

describe("guardian: when.classActive", () => {
  const { evaluate } = req("guardian.cjs");
  const baseTask = { id: 1, title: "class", category: "class", startMin: 13 * 60, endMin: 15 * 60, done: false };
  const nowMin = 14 * 60;
  const idleSec = 2400;

  it("1) classActive true, anythingToday false, class running -> sleep (classActive)", () => {
    const r = evaluate({
      idleSec,
      settings: { away: { enabled: true, idleMin: 30, when: { classActive: true, classSoon: false, anythingToday: false, always: false } } },
      tasks: [baseTask],
      nowMin,
    });
    expect(r.action).toBe("sleep");
    expect(r.match).toBe("classActive");
  });

  it("2) classActive false, same otherwise -> null with class slot reason", () => {
    const r = evaluate({
      idleSec,
      settings: { away: { enabled: true, idleMin: 30, when: { classActive: false, classSoon: false, anythingToday: false, always: false } } },
      tasks: [baseTask],
      nowMin,
    });
    expect(r.action).toBe(null);
    expect(r.reason).toContain("class slot");
  });

  it("3) default-like (all when except always), class running -> sleep (anythingToday)", () => {
    const r = evaluate({
      idleSec,
      settings: { away: { enabled: true, idleMin: 30, when: { classActive: true, classSoon: true, anythingToday: true, always: false } } },
      tasks: [baseTask],
      nowMin,
    });
    expect(r.action).toBe("sleep");
    expect(r.match).toBe("anythingToday");
  });

  it("4) classActive true, anythingToday false, class task done:true -> not classActive", () => {
    const r = evaluate({
      idleSec,
      settings: { away: { enabled: true, idleMin: 30, when: { classActive: true, classSoon: false, anythingToday: false, always: false } } },
      tasks: [{ ...baseTask, done: true }],
      nowMin,
    });
    expect(r.action).toBe(null);
    expect(r.match).not.toBe("classActive");
  });

  it("5) classActive true, class slot already ended -> not classActive", () => {
    const r = evaluate({
      idleSec,
      settings: { away: { enabled: true, idleMin: 30, when: { classActive: true, classSoon: false, anythingToday: false, always: false } } },
      tasks: [baseTask],
      nowMin: 16 * 60,
    });
    expect(r.action).toBe(null);
    expect(r.match).not.toBe("classActive");
  });

  it("6) idleSec 600 (below idleMin), class running, classActive true -> null", () => {
    const r = evaluate({
      idleSec: 600,
      settings: { away: { enabled: true, idleMin: 30, when: { classActive: true, classSoon: false, anythingToday: false, always: false } } },
      tasks: [baseTask],
      nowMin,
    });
    expect(r.action).toBe(null);
  });

  it("7) away.enabled false, class running, classActive true -> null", () => {
    const r = evaluate({
      idleSec,
      settings: { away: { enabled: false, idleMin: 30, when: { classActive: true, classSoon: false, anythingToday: false, always: false } } },
      tasks: [baseTask],
      nowMin,
    });
    expect(r.action).toBe(null);
  });

  it("8) always true -> match always even when classActive is true", () => {
    const r = evaluate({
      idleSec,
      settings: { away: { enabled: true, idleMin: 30, when: { classActive: true, classSoon: false, anythingToday: false, always: true } } },
      tasks: [baseTask],
      nowMin,
    });
    expect(r.action).toBe("sleep");
    expect(r.match).toBe("always");
  });
});
