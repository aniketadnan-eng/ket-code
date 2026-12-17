import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const { CronStore, DAY_MS, ensureNightlySelfReview, nextNightlyAt } = require(path.join(appRoot, "electron", "cron.cjs"));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-cron-"));

describe("CronStore", () => {
  it("fires due jobs, keeps the payload, advances next run, survives restart", () => {
    const dir = tmp();
    let now = 1000000;
    const s = new CronStore(dir, { now: () => now });
    s.create({ title: "nightly", everyMs: DAY_MS, payload: { kind: "nightly_self_review" } });
    now += DAY_MS + 10;
    const fired = s.tick();
    expect(fired).toHaveLength(1);
    expect(fired[0].job.title).toBe("nightly");
    expect(fired[0].payload).toEqual({ kind: "nightly_self_review" });
    expect(s.tick()).toHaveLength(0); // idempotent — next run is a day away
    const s2 = new CronStore(dir, { now: () => now }); // reload from disk
    expect(s2.list({ activeOnly: true })).toHaveLength(1);
    expect(s2.list()[0].runs).toBe(1);
    expect(s2.list()[0].payload).toEqual({ kind: "nightly_self_review" });
  });

  it("missed daily job runs at most once (run_once), never replays", () => {
    const dir = tmp();
    let now = 1000000;
    const s = new CronStore(dir, { now: () => now });
    s.create({ title: "daily", everyMs: DAY_MS, policy: "run_once" });
    now += 5 * DAY_MS; // five days away while app closed
    const fired = s.tick();
    expect(fired).toHaveLength(1);
    expect(fired[0].missed).toBe(true);
    expect(fired[0].job.runs).toBe(1);
    expect(s.tick()).toHaveLength(0); // no replay of the other four nights
  });

  it("policy skip drops stale occurrences without firing", () => {
    const dir = tmp();
    let now = 1000000;
    const s = new CronStore(dir, { now: () => now });
    s.create({ title: "x", everyMs: DAY_MS, policy: "skip" });
    now += 3 * DAY_MS;
    expect(s.tick()).toHaveLength(0);
  });

  it("disable stops firing; enable resumes", () => {
    const dir = tmp();
    let now = 1000000;
    const s = new CronStore(dir, { now: () => now });
    const j = s.create({ title: "y", everyMs: DAY_MS });
    s.disable(j.id);
    now += DAY_MS + 10;
    expect(s.tick()).toHaveLength(0);
    s.enable(j.id);
    expect(s.tick()).toHaveLength(1);
  });
});

describe("nightly self-review job", () => {
  it("schedules the next 3 AM local time", () => {
    const at = new Date(2026, 11, 17, 22, 30, 0, 0).getTime();
    const next = nextNightlyAt(at, 3);
    const d = new Date(next);
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(11);
    expect(d.getDate()).toBe(18);
    expect(d.getHours()).toBe(3);
    expect(d.getMinutes()).toBe(0);

    const early = new Date(2026, 11, 17, 1, 30, 0, 0).getTime();
    expect(new Date(nextNightlyAt(early, 3)).getDate()).toBe(17);
  });

  it("creates exactly one nightly job with payload and run_once policy", () => {
    const dir = tmp();
    const now = new Date(2026, 11, 17, 10, 0, 0, 0).getTime();
    const s = new CronStore(dir, { now: () => now });
    const j1 = ensureNightlySelfReview(s, { now });
    const j2 = ensureNightlySelfReview(s, { now: now + 1000 });
    expect(j1.id).toBe(j2.id);
    expect(j1.source).toBe("system");
    expect(j1.policy).toBe("run_once");
    expect(j1.everyMs).toBe(DAY_MS);
    expect(j1.payload).toEqual({ kind: "nightly_self_review" });
    expect(new Date(j1.at).getHours()).toBe(3);
    expect(s.list({ activeOnly: true })).toHaveLength(1);
  });
});
