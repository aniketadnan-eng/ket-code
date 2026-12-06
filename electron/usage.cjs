// KetCode V5.5 — per-model daily request caps (concept from Quill's LiteLLM budgets,
// implemented natively). When a model hits its daily cap, Ket skips to the next fallback
// instead of burning the quota. Stored in data/usage.json; 0 = unlimited.
const { readJson, writeJsonAtomic, dayKey } = require("./util.cjs");

class UsageStore {
  constructor(dir) {
    this.file = path2(dir);
    this.data = this.load();
  }
  load() {
    const d = readJson(this.file, {});
    const today = dayKey();
    if (d.date !== today || typeof d.byModel !== "object") return { date: today, byModel: {} };
    return d;
  }
  persist() { writeJsonAtomic(this.file, this.data); }
  record(id) {
    const m = (this.data.byModel[id] ??= { req: 0 });
    m.req += 1;
    m.lastAt = Date.now();
    this.persist();
    return m.req;
  }
  isCapped(id, cap) { return cap > 0 && (this.data.byModel[id]?.req ?? 0) >= cap; }
  today() { return this.data.byModel; }
}

const path = require("node:path");
const path2 = (dir) => path.join(dir, "usage.json");

module.exports = { UsageStore };
