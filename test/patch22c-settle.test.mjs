import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { waitSettled } = require("../electron/settle.cjs");
const sleep = async () => {};
const seq = (arr) => { let i = 0; return async () => arr[Math.min(i++, arr.length - 1)]; };
describe("patch22c waitSettled", () => {
  it("S1 returns once the count is steady", async () => {
    const r = await waitSettled(seq([2]), { sleep });
    expect(r).toEqual({ n: 2, ms: 800, stable: true });
  });
  it("S2 does not settle on zero while old answers are still rendering", async () => {
    const r = await waitSettled(seq([0, 0, 0, 0, 3, 3, 3]), { sleep, minCount: 1 });
    expect(r.n).toBe(3);
    expect(r.stable).toBe(true);
  });
  it("S3 waits while the count is still growing", async () => {
    const r = await waitSettled(seq([1, 2, 3, 3, 3, 3]), { sleep });
    expect(r.n).toBe(3);
    expect(r.stable).toBe(true);
  });
  it("S4 gives up at maxMs and says not stable", async () => {
    const r = await waitSettled(seq([0]), { sleep, minCount: 1, maxMs: 2000 });
    expect(r).toEqual({ n: 0, ms: 2000, stable: false });
  });
  it("S5 a failing read counts as zero and never throws", async () => {
    const r = await waitSettled(async () => { throw new Error("x"); }, { sleep });
    expect(r.n).toBe(0);
  });
});
