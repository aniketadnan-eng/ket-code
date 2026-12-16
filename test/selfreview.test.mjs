// KetCode V5.14.4 — SELF REVIEW tests: Ket sends itself to a web AI for a review +
// small tweaks, waits PATIENTLY for the slow reply (the user's exact worry: "z.ai web
// takes a long time to reply — if it doesn't wait and gets an error? shit"), gets the
// tweaked files back as a real zip, gates them, and applies them on itself with a
// rollback zip first. Everything below runs on temp dirs + fake pools only.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-sr-"));
const req = (m) => require(path.join(appRoot, "electron", m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- a minimal fake app (the tree Ket packages + reviews + applies onto) ----------------
function fakeApp(dir) {
  const app = path.join(dir, "app");
  fs.mkdirSync(path.join(app, "electron"), { recursive: true });
  fs.mkdirSync(path.join(app, "src"), { recursive: true });
  fs.mkdirSync(path.join(app, "test"), { recursive: true });
  fs.mkdirSync(path.join(app, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(app, "node_modules", "leftpad"), { recursive: true }); // NEVER packaged
  fs.mkdirSync(path.join(app, "dist"), { recursive: true });                  // NEVER packaged
  fs.mkdirSync(path.join(app, ".git"), { recursive: true });                   // NEVER packaged
  fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "ketcode", version: "5.14.4", main: "electron/main.cjs" }), "utf8");
  const utilLines = ["// a small util module", "const pad = (n) => String(n).padStart(2, \"0\");", "const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;", "const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));", "const sleepSync = () => {};", "", "module.exports = { pad, dayKey, clamp, sleepSync };"];
  fs.writeFileSync(path.join(app, "electron", "util.cjs"), utilLines.join("\n") + "\n", "utf8");
  fs.writeFileSync(path.join(app, "electron", "main.cjs"), "// main\nrequire(\"./util.cjs\");\n", "utf8");
  fs.writeFileSync(path.join(app, "src", "entry.jsx"), "// entry\nexport default 1;\n", "utf8");
  fs.writeFileSync(path.join(app, "test", "unit.test.mjs"), "import { it, expect } from \"vitest\";\nit(\"passes\", () => expect(1).toBe(1));\n", "utf8");
  fs.writeFileSync(path.join(app, "scripts", "build.cjs"), "// build\n", "utf8");
  fs.writeFileSync(path.join(app, "node_modules", "leftpad", "index.js"), "module.exports = () => {};\n", "utf8");
  fs.writeFileSync(path.join(app, "dist", "app.js"), "// bundled\n", "utf8");
  fs.writeFileSync(path.join(app, ".git", "config"), "[core]\n", "utf8");
  return app;
}

/** The util.cjs with ONE line tweaked (a genuine small review tweak). */
const TWEAKED_UTIL = ["// a small util module", "const pad = (n) => String(n).padStart(2, \"0\");", "const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;", "const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));", "const sleepSync = () => {}; // no-op kept for compatibility", "", "module.exports = { pad, dayKey, clamp, sleepSync };"].join("\n") + "\n";
const fencedTweak = (content) => `Thanks for sharing! One tiny tweak for you:\n\n\`\`\`js\n// electron/util.cjs\n${content}\`\`\`\n\nThat's all — everything else looks solid.`;

function fakePool(behavior) {
  const calls = [];
  return {
    calls,
    async askCode(prompt, opts) { calls.push({ prompt, opts }); return behavior(prompt, opts, calls.length); },
  };
}
const okGate = async () => ({ ok: true, skipped: false, exit: 0 });
const runDeps = (over = {}) => ({
  execGate: okGate,
  suiteGate: async () => ({ ok: true, skipped: false, exit: 0, summary: "12 passed" }),
  ...over,
});

// ---- the zip writer / reader -----------------------------------------------------------
describe("selfreview: the zip round trip (zero new dependencies)", () => {
  const S = req("selfreview.cjs");
  it("writes and reads back a real zip: text, binary, unicode — byte for byte", () => {
    const dir = tmp();
    const zip = path.join(dir, "probe.zip");
    S.writeZip(zip, [
      { name: "electron/a.cjs", data: "const x = 1;\n" },
      { name: "assets/blob.bin", data: Buffer.from([0, 1, 2, 255, 254, 0, 9, 8]) },
      { name: "src/über-unicode.md", data: "# über\nünïcode ✓\n" },
    ]);
    const back = S.readZip(zip);
    expect(back.map((e) => e.name)).toEqual(["electron/a.cjs", "assets/blob.bin", "src/über-unicode.md"]);
    expect(String(back[0].data)).toBe("const x = 1;\n");
    expect(Buffer.from(back[1].data)).toEqual(Buffer.from([0, 1, 2, 255, 254, 0, 9, 8]));
    expect(String(back[2].data)).toBe("# über\nünïcode ✓\n");
  });
  it("the zip is a REAL zip (PK signature + readable by standard tools)", () => {
    const dir = tmp();
    const zip = path.join(dir, "probe.zip");
    S.writeZip(zip, [{ name: "a.txt", data: "hello zip\n" }]);
    const head = fs.readFileSync(zip).subarray(0, 4);
    expect([...head]).toEqual([0x50, 0x4b, 0x03, 0x04]); // PK\x03\x04
  });
  it("rejects a corrupt zip with a clear error", () => {
    const dir = tmp();
    const p = path.join(dir, "junk.zip");
    fs.writeFileSync(p, Buffer.from("this is not a zip at all"));
    expect(() => S.readZip(p)).toThrow(/not a zip file/i);
  });
});

// ---- packaging Ket itself ---------------------------------------------------------------
describe("selfreview: packageSelf + inlineSources + the prompt", () => {
  const S = req("selfreview.cjs");
  it("packages the app source (never node_modules / dist / .git) with a manifest inside", () => {
    const dir = tmp();
    const app = fakeApp(dir);
    const pack = S.packageSelf(app, path.join(dir, "out"), { now: () => 1700000000000 });
    expect(pack.files.map((f) => f.rel).sort()).toEqual([
      "electron/main.cjs", "electron/util.cjs", "package.json", "scripts/build.cjs", "src/entry.jsx", "test/unit.test.mjs",
    ]);
    expect(fs.existsSync(pack.zip)).toBe(true);
    const back = S.readZip(pack.zip);
    const names = back.map((e) => e.name);
    expect(names).toContain("KET-SELF-REVIEW.txt");
    expect(names).not.toContain("node_modules/leftpad/index.js");
    expect(names).not.toContain("dist/app.js");
    expect(names).not.toContain(".git/config");
    const manifest = String(back.find((e) => e.name === "KET-SELF-REVIEW.txt").data);
    expect(manifest).toMatch(/KetCode self-review package/);
    expect(manifest).toContain("electron/util.cjs");
    expect(String(back.find((e) => e.name === "electron/util.cjs").data)).toBe(fs.readFileSync(path.join(app, "electron", "util.cjs"), "utf8"));
  });
  it("inlines the sources (electron first) and SCRUBS secrets; the prompt carries the exact contract", () => {
    const dir = tmp();
    const app = fakeApp(dir);
    fs.writeFileSync(path.join(app, "electron", "secret.cjs"), "// oops\nconst key = \"sk-abcdefghijklmnop1234567890\";\n", "utf8");
    const pack = S.packageSelf(app, path.join(dir, "out"), { now: () => 1700000000000 });
    const { parts, omitted } = S.inlineSources(pack.files, app);
    expect(parts.length).toBeGreaterThan(3);
    expect(parts[0].rel).toBe("electron/main.cjs"); // electron/ is ranked first
    const secretPart = parts.find((p) => p.rel === "electron/secret.cjs");
    expect(secretPart.text).not.toContain("sk-abcdefghijklmnop1234567890");
    expect(secretPart.text).toMatch(/sk-<REDACTED>/);
    const prompt = S.buildReviewPrompt({ sources: parts, omitted, focus: "error handling", fileCount: pack.files.length, zipBytes: pack.bytes });
    expect(prompt).toMatch(/please/i);
    expect(prompt).toMatch(/TWEAK IT A LITTLE/i);
    expect(prompt).toMatch(/fenced code block/i);
    expect(prompt).toMatch(/`\/\/ electron\/webconsult\.cjs`/);
    expect(prompt).toContain("--- electron/util.cjs");
    expect(prompt).toContain("What I'd most like you to look at: error handling");
    expect(prompt.length).toBeLessThan(150000); // fits the patient send budget
  });
});

// ---- the small-tweak guard ---------------------------------------------------------------
describe("selfreview: the small-tweak guard (a review tweaks, it never rewrites)", () => {
  const S = req("selfreview.cjs");
  const texts = { "electron/util.cjs": "line 1\nline 2\nline 3\n" };
  it("accepts a genuine small tweak with exact add/del counts", () => {
    const r = S.assertSmallTweak(texts, [{ path: "electron/util.cjs", content: "line 1\nline 2 changed\nline 3\n" }]);
    expect(r.ok).toBe(true);
    expect(r.stats[0].add).toBe(1);
    expect(r.stats[0].del).toBe(1);
  });
  it("rejects paths Ket never sent", () => {
    const r = S.assertSmallTweak(texts, [{ path: "evil.sh", content: "rm -rf /\n" }]);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/never sent/i);
  });
  it("rejects empty content (a tweak never deletes a file)", () => {
    const r = S.assertSmallTweak(texts, [{ path: "electron/util.cjs", content: "" }]);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/EMPTY/i);
  });
  it("rejects a rewrite of a large file (over 60% changed)", () => {
    const big = { "electron/big.cjs": Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") + "\n" };
    const rewritten = Array.from({ length: 40 }, (_, i) => `totally different ${i}`).join("\n") + "\n";
    const r = S.assertSmallTweak(big, [{ path: "electron/big.cjs", content: rewritten }]);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/rewrite, not a tweak/i);
  });
  it("rejects too many files and too many total lines", () => {
    const many = {};
    const parsed = [];
    for (let i = 0; i < 13; i += 1) { many[`f${i}.cjs`] = "a\nb\n"; parsed.push({ path: `f${i}.cjs`, content: "a\nc\n" }); }
    expect(S.assertSmallTweak(many, parsed).ok).toBe(false);
    const long = { "electron/x.cjs": "old\n" };
    expect(S.assertSmallTweak(long, [{ path: "electron/x.cjs", content: Array.from({ length: 500 }, (_, i) => `n${i}`).join("\n") }]).ok).toBe(false);
  });
  it("no parsed files means a clean review, not a failure", () => {
    const r = S.assertSmallTweak(texts, []);
    expect(r.ok).toBe(true);
    expect(r.noChanges).toBe(true);
  });
});

// ---- the patient review round trip -------------------------------------------------------
describe("selfreview: the review round trip (patient with the slow reply)", () => {
  const S = req("selfreview.cjs");

  it("WAITS OUT a slow reply (3.5 s) and completes — a slow web AI is never an error", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    const sr = new S.SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    const notes = [];
    const pool = fakePool(async () => { await sleep(3500); return { ok: true, service: "Z.ai (web)", serviceId: "zai", answer: fencedTweak(TWEAKED_UTIL) }; });
    const t0 = Date.now();
    const r = await sr.run({ pool, focus: "error handling", onNote: (m) => notes.push(m), ...runDeps() });
    expect(r.ok).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(3400); // Ket WAITED, it did not error out
    // the PATIENT budget actually reached the pool
    expect(pool.calls[0].opts.timeoutMs).toBe(600000);       // a 10-minute answer poll
    expect(pool.calls[0].opts.loginWaitMs).toBe(300000);
    expect(pool.calls[0].opts.visible).toBe(true);
    expect(pool.calls[0].opts.maxChars).toBe(150000);        // the whole source fits
    expect(pool.calls[0].opts.maxAnswerChars).toBe(100000);  // the multi-file reply fits
    // the human-facing notes tell the truth about the wait
    expect(notes.some((n) => /waits patiently/i.test(n))).toBe(true);
    expect(notes.some((n) => /reply received after/i.test(n))).toBe(true);
    // the tweak summary (NO code in the result — the token rule)
    expect(r.files.length).toBe(1);
    expect(r.files[0].path).toBe("electron/util.cjs");
    expect(r.files[0].add).toBe(1);
    expect(r.files[0].del).toBe(1);
    expect(JSON.stringify(r)).not.toContain("no-op kept for compatibility"); // the tweaked CODE stays out
    // the inbound zip Ket "gets back" + the working copy + the gates
    const inbound = S.readZip(r.inboundZip);
    expect(inbound.map((e) => e.name)).toEqual(["electron/util.cjs"]);
    expect(String(inbound[0].data)).toBe(TWEAKED_UTIL);
    expect(fs.readFileSync(path.join(r.workingDir, "electron", "util.cjs"), "utf8")).toBe(TWEAKED_UTIL);
    expect(r.gates.map((g) => g.name)).toEqual(["syntax", "the app's own test suite"]);
    expect(r.gatesOk).toBe(true);
    expect(r.needsRebuild).toBe(true); // an electron/ change needs a restart
    expect(String(r.hint)).toMatch(/self_review_apply/);
  }, 30000);

  it("a true timeout is a clean, kind error — and nothing was changed", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    const sr = new S.SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    const pool = fakePool(async () => ({ ok: false, reason: "zai — the whole consult timed out after 600 s" }));
    const r = await sr.run({ pool, ...runDeps() });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/timed out after 600 s/);
    expect(String(r.hint)).toMatch(/nothing was changed/i);
    expect(fs.readFileSync(path.join(app, "electron", "util.cjs"), "utf8")).not.toBe(TWEAKED_UTIL);
  });

  it("a reply that REWRITES a file is rejected (tweaks only)", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    // a 40-line file — a full rewrite of it is far past the 60% tweak limit
    const big = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i}; // original ${i}`).join("\n") + "\n";
    fs.writeFileSync(path.join(app, "electron", "big.cjs"), big, "utf8");
    const sr = new S.SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    const rewritten = Array.from({ length: 40 }, (_, i) => `const completelyDifferent${i} = ${i};`).join("\n") + "\n";
    const pool = fakePool(async () => ({ ok: true, service: "Gemini (web)", answer: "```js\n// electron/big.cjs\n" + rewritten + "```" }));
    const r = await sr.run({ pool, ...runDeps() });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/rewrite, not a tweak/i);
  });

  it("a reply with an unknown path is rejected outright", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    const sr = new S.SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    const pool = fakePool(async () => ({ ok: true, service: "Gemini (web)", answer: "```js\n// electron/evil.cjs\nprocess.exit(1);\n```" }));
    const r = await sr.run({ pool, ...runDeps() });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/never sent/i);
  });

  it("a CLEAN review (\"looks good, nothing to tweak\") is a success, not an error — and no re-ask happens", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    const sr = new S.SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    const pool = fakePool(async () => ({ ok: true, service: "DeepSeek (web)", answer: "Everything looks good — nothing needs a tweak. Solid little app!" }));
    const r = await sr.run({ pool, ...runDeps() });
    expect(r.ok).toBe(true);
    expect(r.noChanges).toBe(true);
    expect(pool.calls.length).toBe(1); // a clean review is NOT re-asked
  });

  it("a garbled reply is re-asked ONCE, then a good reply completes the loop", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    const sr = new S.SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    const garbled = "Thanks for the code! I reviewed everything carefully. " + Array.from({ length: 30 }, (_, i) => `Section ${i}: your module structure is reasonable, though the utilities could use clearer naming and the tests are a bit thin on edge cases.`).join(" ");
    const pool = fakePool(async (_p, _o, n) => (n === 1
      ? { ok: true, service: "ChatGPT (web)", answer: garbled } // long, no fences, no clean verdict
      : { ok: true, service: "ChatGPT (web)", answer: fencedTweak(TWEAKED_UTIL) }));
    const r = await sr.run({ pool, ...runDeps() });
    expect(r.ok).toBe(true);
    expect(pool.calls.length).toBe(2);
    expect(r.files[0].path).toBe("electron/util.cjs");
  });

  it("a failed gate refuses everything: no job, no apply", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    const sr = new S.SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    const pool = fakePool(async () => ({ ok: true, service: "Z.ai (web)", answer: fencedTweak(TWEAKED_UTIL) }));
    const r = await sr.run({ pool, ...runDeps({ suiteGate: async () => ({ ok: false, skipped: false, exit: 1, summary: "1 failed" }) }) });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/gate failed/i);
    const applied = sr.applyJob(r.id);
    expect(applied.ok).toBe(false); // a gate-failed review NEVER applies
  });
});

// ---- apply + rollback ---------------------------------------------------------------------
describe("selfreview: apply on itself + rollback", () => {
  const S = req("selfreview.cjs");

  function readyReview(dir) {
    const app = fakeApp(dir);
    const sr = new S.SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    const pool = fakePool(async () => ({ ok: true, service: "Z.ai (web)", serviceId: "zai", answer: fencedTweak(TWEAKED_UTIL) }));
    return { app, sr, pool };
  }

  it("applies a gate-passed review: the app file really changes, a rollback zip is written FIRST", async () => {
    const dir = tmp();
    const { app, sr, pool } = readyReview(dir);
    const r = await sr.run({ pool, ...runDeps() });
    expect(r.ok).toBe(true);
    const before = fs.readFileSync(path.join(app, "electron", "util.cjs"), "utf8");
    const a = sr.applyJob(r.id);
    expect(a.ok).toBe(true);
    expect(a.applied).toEqual(["electron/util.cjs"]);
    expect(a.needsRebuild).toBe(true); // honest: an electron/ change needs a restart
    expect(fs.readFileSync(path.join(app, "electron", "util.cjs"), "utf8")).toBe(TWEAKED_UTIL);
    // the rollback zip holds the EXACT previous content
    expect(fs.existsSync(a.rollbackZip)).toBe(true);
    const back = S.readZip(a.rollbackZip);
    expect(String(back[0].data)).toBe(before);
    // applying twice is refused
    expect(sr.applyJob(r.id).ok).toBe(false);
    // status shows the job as applied
    const st = sr.status();
    expect(st.jobs.some((j) => j.id === r.id && j.gatesOk && j.appliedAt)).toBe(true);
  }, 30000);

  it("rollback() restores the exact previous file", async () => {
    const dir = tmp();
    const { app, sr, pool } = readyReview(dir);
    const r = await sr.run({ pool, ...runDeps() });
    const before = fs.readFileSync(path.join(app, "electron", "util.cjs"), "utf8");
    sr.applyJob(r.id);
    expect(fs.readFileSync(path.join(app, "electron", "util.cjs"), "utf8")).toBe(TWEAKED_UTIL);
    const rb = sr.rollback(r.id);
    expect(rb.ok).toBe(true);
    expect(fs.readFileSync(path.join(app, "electron", "util.cjs"), "utf8")).toBe(before);
  }, 30000);

  it("apply with no finished review is a clean error", () => {
    const dir = tmp();
    const { sr } = readyReview(dir);
    expect(sr.applyJob(null).ok).toBe(false);
    expect(sr.applyJob("r-doesnotexist").ok).toBe(false);
  });
});

// ---- the suite gate honesty ----------------------------------------------------------------
describe("selfreview: the suite gate is honest when vitest is not next to the app", () => {
  const S = req("selfreview.cjs");
  it("skips with an exact note when node_modules/vitest is absent (a packaged build)", async () => {
    const dir = tmp();
    const app = fakeApp(dir); // no node_modules — like a packaged install
    const sr = new S.SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    const g = await sr.defaultSuiteGate(path.join(dir, "nowhere"), async () => ({ ok: true, out: "", errOut: "" }));
    expect(g.skipped).toBe(true);
    expect(g.note).toMatch(/vitest not available/i);
  });
  it("runs the app's own vitest from the app's node_modules inside the working copy", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    fs.mkdirSync(path.join(app, "node_modules", "vitest"), { recursive: true });
    fs.writeFileSync(path.join(app, "node_modules", "vitest", "vitest.mjs"), "// fake entry\n", "utf8");
    const sr = new S.SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    let ran = null;
    const g = await sr.defaultSuiteGate(path.join(dir, "work"), async (cmd, opts) => { ran = { cmd, opts }; return { ok: true, out: " Test Files  9 passed (9)\n      Tests  187 passed | 1 skipped (188)", errOut: "" }; });
    expect(g.ok).toBe(true);
    expect(g.summary).toBe("187 tests passed");
    expect(ran.cmd).toMatch(/node ".*vitest\.mjs" run --reporter=dot/);
    expect(ran.opts.cwd).toBe(path.join(dir, "work")); // the suite ran against the WORKING COPY
  });
});
