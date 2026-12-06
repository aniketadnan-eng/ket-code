"use strict";
// Patch 22c - wait until a count (old answers on a resumed chat) stops changing.
async function waitSettled(read, opts = {}) {
  const intervalMs = opts.intervalMs ?? 400;
  const stableReads = opts.stableReads ?? 3;
  const maxMs = opts.maxMs ?? 8000;
  const minCount = opts.minCount ?? 0;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let last = -1;
  let same = 0;
  let waited = 0;
  for (;;) {
    let v = 0;
    try { v = Number(await read()) || 0; } catch { v = 0; }
    same = v === last ? same + 1 : 1;
    last = v;
    if (same >= stableReads && v >= minCount) return { n: v, ms: waited, stable: true };
    if (waited >= maxMs) return { n: v, ms: waited, stable: false };
    await sleep(intervalMs);
    waited += intervalMs;
  }
}
module.exports = { waitSettled };
