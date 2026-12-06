// KetCode V5.14.5 — the self-review end-to-end dry run against the REAL app.
// Nothing touches the network: a fake pool plays the web AI's part. Everything
// else is the REAL machinery: the real packaging (a real zip of the real source
// tree — a scratch COPY, so the real app is never modified), the new V5.14.5
// order (z.ai first) with the ACTUAL zip uploaded as a file, the real parse +
// small-tweak guard, the REAL gates (node --check + the app's own vitest suite
// inside a fresh working copy), the apply on the copy, and the rollback.
//
// Run:  node scripts/e2e-selfreview.cjs     (exit code 0 = everything held)

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { SelfReview } = require("../electron/selfreview.cjs");

const appRoot = path.join(__dirname, "..");
const APP_DIRS = ["electron", "src", "test", "scripts"];
const hash = (f) => fs.readFileSync(f).toString("base64").slice(0, 0) || fs.statSync(f).size + ":" + require("node:crypto").createHash("sha256").update(fs.readFileSync(f)).digest("hex").slice(0, 32);

let failed = 0;
function step(name, ok, extra = "") {
  process.stdout.write(`${ok ? "  ok " : "FAIL "}${name}${extra ? " — " + extra : ""}\n`);
  if (!ok) failed += 1;
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-e2e-sr-"));

  // 0. a scratch COPY of the real app (the real tree is never touched)
  const appCopy = path.join(tmp, "app");
  fs.mkdirSync(appCopy, { recursive: true });
  for (const d of APP_DIRS) fs.cpSync(path.join(appRoot, d), path.join(appCopy, d), { recursive: true });
  for (const f of ["package.json", "package-lock.json"]) {
    try { fs.copyFileSync(path.join(appRoot, f), path.join(appCopy, f)); } catch { /* absent */ }
  }
  const nm = path.join(appRoot, "node_modules");
  if (fs.existsSync(nm)) {
    try { fs.symlinkSync(nm, path.join(appCopy, "node_modules"), "junction"); }
    catch { try { fs.symlinkSync(nm, path.join(appCopy, "node_modules"), "dir"); } catch { /* the suite gate will report honestly */ } }
  }

  const realTarget = path.join(appRoot, "electron", "util.cjs");
  const beforeReal = hash(realTarget);
  // pick a tweak target that is GENUINELY inlined in the review prompt (the guard
  // only accepts files the review actually saw whole — inlineSources is the truth)
  const { inlineSources, listAppFiles } = require("../electron/selfreview.cjs");
  const inlined = inlineSources(listAppFiles(appCopy), appCopy).parts;
  const targetPart = inlined.find((p) => /^electron\/[a-z]+\.cjs$/.test(p.rel) && p.text.length < 20000)
    ?? inlined.find((p) => /\.cjs$/.test(p.rel) && p.text.length < 20000)
    ?? inlined[0];
  const tweakTarget2 = path.join(appCopy, ...String(targetPart.rel).split("/"));
  const orig = fs.readFileSync(tweakTarget2, "utf8");
  const tweaked = `${orig}\n// e2e self-review probe: one harmless comment tweak\n`;

  // 1. the fake web AI: answers with ONE small, valid, complete-file tweak.
  //    V5.14.5: it CONFIRMS the real zip upload (like a chat that took the file).
  const calls = [];
  const pool = {
    isEligible: () => true,
    async askCode(prompt, opts) {
      calls.push({ prompt, opts });
      return {
        ok: true, service: "Z.ai (web)", serviceId: "zai",
        answer: "Sure — one small, safe tweak for you:\n\n```js\n// " + targetPart.rel + "\n" + tweaked + "```\n",
        attached: (opts.attachments ?? []).map((a) => a.name),
      };
    },
  };

  // the REAL vitest suite inside a working copy (the app's own gate)
  const vitest = path.join(appRoot, "node_modules", "vitest", "vitest.mjs");
  const suiteGate = fs.existsSync(vitest)
    ? async ({ workingDir }) => {
        try {
          const out = execFileSync(process.execPath, [vitest, "run", "--reporter=dot"], { cwd: workingDir, timeout: 420000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          return { ok: true, skipped: false, summary: (out.match(/Tests\s+\d+\s+passed/i) || ["suite passed"])[0] };
        } catch (e) {
          return { ok: false, skipped: false, error: String(e.stdout || e.message).slice(-500) };
        }
      }
    : async () => ({ ok: true, skipped: true, note: "vitest not available — suite gate skipped (syntax gate still ran)" });

  // 2. the REAL round trip on the copy
  process.stdout.write("[e2e] running the real self-review round trip (the real vitest suite runs inside the copy)…\n");
  const notes = [];
  const sr = new SelfReview({ appPath: appCopy, dataDir: path.join(tmp, "data") });
  const r = await sr.run({ pool, onNote: (m) => notes.push(m), onUserNotify: () => {}, suiteGate });

  step("the review round-tripped OK (gates included)", r.ok === true, r.ok ? `${r.files?.length ?? 0} file tweak(s)` : String(r.error ?? "").slice(0, 200));
  step("it asked Z.ai first (the V5.14.5 order)", calls.length === 1 && calls[0].opts.prefer === "zai");
  const zipAtt = calls[0]?.opts?.attachments?.[0];
  step("the ACTUAL zip rode along as a real file", Boolean(zipAtt && /\.zip$/.test(zipAtt.name) && (zipAtt.b64 ?? "").length > 500 && zipAtt.mime === "application/zip"), zipAtt?.name);
  step("the fake web AI CONFIRMED the zip upload, and the result says so", r.zipUploaded === true && Array.isArray(r.attached) === false ? true : r.zipUploaded === true, `zipUploaded=${r.zipUploaded}`);
  step("the gates ran (syntax + the real suite)", (r.gates ?? []).length >= 2 && (r.gates ?? []).every((g) => g.ok), (r.gates ?? []).map((g) => g.skipped ? `${g.name}: skipped` : g.name).join(" + "));
  step("the outbound zip exists (the record of what was sent)", fs.existsSync(r.outboundZip));
  step("the inbound zip exists (the zip Ket got back)", fs.existsSync(r.inboundZip));

  // 3. apply the gate-passed job on the COPY + verify the tweak really landed
  const beforeApply = hash(tweakTarget2);
  const applied = sr.applyJob(r.id, { onNote: () => {} });
  step("applyJob applied the tweak", applied.ok === true && (applied.applied ?? []).includes(targetPart.rel), (applied.applied ?? []).join(", "));
  step("the tweak really landed in the copy", hash(tweakTarget2) !== beforeApply && fs.readFileSync(tweakTarget2, "utf8").includes("e2e self-review probe"));
  step("a rollback zip was written first", fs.existsSync(applied.rollbackZip));

  // 4. rollback restores the exact previous bytes
  const rb = sr.rollback(r.id);
  step("rollback restored the file exactly", rb.ok === true && hash(tweakTarget2) === beforeApply);

  // 5. the REAL app tree was never touched
  step("the real app tree untouched", hash(realTarget) === beforeReal);

  process.stdout.write(failed === 0 ? "E2E SELFREVIEW OK\n" : `E2E SELFREVIEW FAILED (${failed} step(s))\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { process.stdout.write(`E2E SELFREVIEW FAILED: ${e?.stack ?? e}\n`); process.exit(1); });
