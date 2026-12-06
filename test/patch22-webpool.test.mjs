import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { WebPool } = require("../electron/webpool.cjs");
function fake(seen) {
  const f = {
    state: { services: { chatgpt: { enabled: true, signedIn: true, cooldownUntil: 0 } } },
    isEligible: () => true, pick: () => "chatgpt", inFlight: new Set(),
    runExclusive: (id, fn) => fn(), respectGap: async () => {}, logSend: () => {},
    consultFor: () => ({ ask: async (p, o) => { seen.opts = o; return { ok: true, answer: "x" }; } }),
    noteResult: () => ({}), persist: () => {}, now: () => Date.now(), whyNot: () => "",
  };
  f.runJob = (o) => WebPool.prototype.runJob.call(f, o);
  return f;
}
describe("patch22 webpool resumeUrl", () => {
  it("W1 resumeUrl reaches the consult ask", async () => {
    const seen = {}; const f = fake(seen);
    const r = await WebPool.prototype.askText.call(f, "hi", { prefer: "chatgpt", resumeUrl: "https://chatgpt.com/c/abc12345-def" });
    expect(r.ok).toBe(true);
    expect(seen.opts.resumeUrl).toBe("https://chatgpt.com/c/abc12345-def");
  });
  it("W2 without resumeUrl the key is absent", async () => {
    const seen = {}; const f = fake(seen);
    await WebPool.prototype.askText.call(f, "hi", { prefer: "chatgpt" });
    expect("resumeUrl" in seen.opts).toBe(false);
  });
  it("W3 an empty resumeUrl is not forwarded", async () => {
    const seen = {}; const f = fake(seen);
    await WebPool.prototype.askText.call(f, "hi", { prefer: "chatgpt", resumeUrl: "" });
    expect("resumeUrl" in seen.opts).toBe(false);
  });
});
