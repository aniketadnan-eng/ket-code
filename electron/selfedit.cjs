"use strict";
// KetCode V5.14.8 - safe self-edit: snapshot before, verify after, roll back on failure.
//   1. snapshot(files)          copies the current bytes to a safe-state folder
//   2. verifyChanges({ files }) node --check, then the tests, then the renderer build
//   3. rollback(snap)           restores the snapshot when step 2 fails
// Every step is bounded, and every failure returns a plain reason, never a throw.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CHECK_EXT = new Set([".js", ".cjs", ".mjs"]);
const DEFAULT_KEEP = 10;

function relSafe(rootDir, rel) {
  const root = path.resolve(rootDir || ".");
  const abs = path.resolve(root, String(rel === undefined || rel === null ? "" : rel));
  const r = path.relative(root, abs);
  if (!r || r.startsWith("..") || path.isAbsolute(r)) return null;
  return abs;
}

function stampNow() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function listSnapshots(base) {
  try {
    return fs.readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();
  } catch { return []; }
}

function pruneSnapshots(base, keep = DEFAULT_KEEP) {
  const all = listSnapshots(base);
  for (const name of all.slice(Math.max(1, Number(keep) || DEFAULT_KEEP))) {
    try { fs.rmSync(path.join(base, name), { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function snapshot(files, { rootDir, storeDir, keep = DEFAULT_KEEP } = {}) {
  const root = path.resolve(rootDir || ".");
  const base = path.resolve(storeDir || path.join(root, ".ket-safestate"));
  const stamp = stampNow();
  const dir = path.join(base, stamp);
  const saved = [];
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return { ok: false, stamp, dir, files: [], error: String((e && e.message) || e) }; }
  for (const raw of files || []) {
    const abs = relSafe(root, raw);
    if (!abs) continue;
    const rel = path.relative(root, abs).replace(/\\/g, "/");
    if (fs.existsSync(abs)) {
      const backup = path.join(dir, "files", rel);
      try {
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.copyFileSync(abs, backup);
        saved.push({ rel, backup, existed: true });
      } catch (e) {
        return { ok: false, stamp, dir, files: saved, error: "could not back up " + rel + ": " + String((e && e.message) || e) };
      }
    } else {
      saved.push({ rel, backup: "", existed: false });
    }
  }
  pruneSnapshots(base, keep);
  return { ok: true, stamp, dir, files: saved };
}

function rollback(snap, { rootDir } = {}) {
  const out = { ok: true, restored: [], removed: [], errors: [] };
  const root = path.resolve(rootDir || (snap && snap.dir) || ".");
  for (const item of (snap && snap.files) || []) {
    const abs = item.rel ? relSafe(root, item.rel) : null;
    if (!abs) { out.errors.push("bad path: " + item.rel); continue; }
    try {
      if (item.existed && item.backup) {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.copyFileSync(item.backup, abs);
        out.restored.push(item.rel);
      } else if (!item.existed) {
        fs.rmSync(abs, { force: true });
        out.removed.push(item.rel);
      }
    } catch (e) { out.errors.push(item.rel + ": " + String((e && e.message) || e)); }
  }
  out.ok = out.errors.length === 0;
  return out;
}

function runShell(cmd, { cwd, timeoutMs = 300000 } = {}) {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  const out = String(((r && r.stdout) || "") + ((r && r.stderr) || "")).trim();
  const code = r && typeof r.status === "number" ? r.status : (r && r.error ? -1 : 0);
  return { ok: code === 0, exitCode: code, output: out.slice(-4000) };
}

function verifyChanges({ files = [], rootDir, run = null, checks = ["syntax", "test", "build"] } = {}) {
  const root = path.resolve(rootDir || ".");
  // shell: true everywhere, so npm.cmd works on Windows + Node 24 (EINVAL fix)
  const runCmd = typeof run === "function" ? run : (cmd, opts) => runShell(cmd, { cwd: root, ...(opts || {}) });
  const wanted = new Set(Array.isArray(checks) ? checks : []);
  const out = { ok: true, checks: [], reason: "" };

  if (wanted.has("syntax")) {
    const bad = [];
    for (const raw of files) {
      const abs = relSafe(root, raw);
      if (!abs || !CHECK_EXT.has(path.extname(abs).toLowerCase())) continue;
      if (!fs.existsSync(abs)) continue;
      const r = spawnSync(process.execPath, ["--check", abs], { timeout: 15000, encoding: "utf8", windowsHide: true });
      if (r.status !== 0) bad.push(path.relative(root, abs).replace(/\\/g, "/") + ": " + String((r.stderr || "syntax error")).split(/\r?\n/).filter(Boolean).slice(0, 2).join(" "));
    }
    const ok = bad.length === 0;
    out.checks.push({ name: "syntax", ok, detail: ok ? "node --check passed on every changed file" : bad.join(" | ") });
    if (!ok) { out.ok = false; out.reason = "syntax check failed - " + bad[0]; return out; }
  }

  if (wanted.has("test")) {
    // V5.14.8: on Windows + Node 24 a spawn of npm.cmd throws EINVAL, so run the real
    // vitest entry with THIS node binary when it is installed. npm is only the fallback.
    const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
    const cmd = fs.existsSync(vitest)
      ? `"${process.execPath}" "${vitest}" run --reporter=dot`
      : "npm test -- --run";
    const r = runCmd(cmd, { timeoutMs: 300000 });
    const ok = !!(r && r.ok);
    out.checks.push({ name: "test", ok, detail: ok ? "the test suite passed" : ("the test suite failed: " + String((r && (r.output || r.reason)) || "no output").slice(-1500)) });
    if (!ok) { out.ok = false; out.reason = "the test suite failed"; return out; }
  }

  if (wanted.has("build")) {
    const r = runCmd("node scripts/build-renderer.cjs", { timeoutMs: 180000 });
    const ok = !!(r && r.ok);
    out.checks.push({ name: "build", ok, detail: ok ? "the renderer built" : ("the renderer build failed: " + String((r && (r.output || r.reason)) || "no output").slice(-1500)) });
    if (!ok) { out.ok = false; out.reason = "the renderer build failed"; return out; }
  }

  return out;
}

/** One object the orchestrator can use: snapshot before an apply, verify after, roll back
 *  when verify fails. The snapshot is kept in memory, so a failed edit self-heals. */
function unifiedDiffLines(oldLines, newLines, ctx = 8) {
  const m = oldLines.length, n = newLines.length;
  if (m * n > 400000) return ["@@ -1," + m + " +1," + n + " @@", ...oldLines.slice(0, 40).map((l) => "-" + l), ...newLines.slice(0, 40).map((l) => "+" + l)];
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) dp[i][j] = oldLines[i] === newLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) { ops.push({ t: " ", l: oldLines[i], oi: i + 1, ni: j + 1 }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: "-", l: oldLines[i], oi: i + 1, ni: j + 1 }); i++; }
    else { ops.push({ t: "+", l: newLines[j], oi: i + 1, ni: j + 1 }); j++; }
  }
  while (i < m) { ops.push({ t: "-", l: oldLines[i], oi: i + 1, ni: j + 1 }); i++; }
  while (j < n) { ops.push({ t: "+", l: newLines[j], oi: i + 1, ni: j + 1 }); j++; }
  const changedIdx = ops.map((o, idx) => (o.t !== " " ? idx : -1)).filter((idx) => idx >= 0);
  if (!changedIdx.length) return [];
  const out = [];
  let idx = 0;
  while (idx < changedIdx.length) {
    const start = Math.max(0, changedIdx[idx] - ctx);
    let end = Math.min(ops.length - 1, changedIdx[idx] + ctx);
    while (idx + 1 < changedIdx.length && changedIdx[idx + 1] - ctx <= end + 1) { idx++; end = Math.min(ops.length - 1, changedIdx[idx] + ctx); }
    const slice = ops.slice(start, end + 1);
    const oStart = slice[0].oi, nStart = slice[0].ni;
    const oLen = slice.filter((x) => x.t !== "+").length, nLen = slice.filter((x) => x.t !== "-").length;
    out.push(`@@ -${oStart},${oLen} +${nStart},${nLen} @@`);
    for (const op of slice) out.push(op.t + op.l);
    idx++;
  }
  return out;
}

function diffFromSnapshot(snap, { rootDir, files = [], maxChars = 10000 } = {}) {
  const root = path.resolve(rootDir || (snap && snap.dir) || ".");
  const byRel = new Map();
  for (const item of (snap && snap.files) || []) if (item && item.rel) byRel.set(item.rel, item);
  for (const raw of files || []) {
    const abs = relSafe(root, raw);
    if (!abs) continue;
    const rel = path.relative(root, abs).replace(/\\/g, "/");
    if (!byRel.has(rel)) byRel.set(rel, { rel, backup: "", existed: false, untracked: true });
  }
  const chunks = [];
  for (const [rel, item] of byRel.entries()) {
    const abs = relSafe(root, rel);
    if (!abs) continue;
    const existsNow = fs.existsSync(abs);
    const afterText = existsNow ? fs.readFileSync(abs, "utf8") : "";
    if (item.untracked) {
      if (existsNow && afterText.trim()) chunks.push(`--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${afterText.split(/\r?\n/).length} @@\n` + afterText.split(/\r?\n/).slice(0, 120).map((l) => "+" + l).join("\n"));
      continue;
    }
    const beforeText = item.existed && item.backup && fs.existsSync(item.backup) ? fs.readFileSync(item.backup, "utf8") : "";
    if (beforeText === afterText) continue;
    const hunks = unifiedDiffLines(beforeText.split(/\r?\n/), afterText.split(/\r?\n/), 8);
    if (hunks.length) chunks.push(`--- a/${rel}\n+++ b/${rel}\n` + hunks.join("\n"));
  }
  const joined = chunks.join("\n\n");
  return joined.length > maxChars ? joined.slice(0, maxChars - 20) + "\n...[diff truncated]" : joined;
}

function makeSafeApplier({ rootDir, storeDir, checks = ["syntax", "test", "build"] } = {}) {
  let snap = null;
  return {
    snapshot(files) { snap = snapshot(files, { rootDir, storeDir }); return snap; },
    verify(args = {}) { return verifyChanges({ files: args.files || [], rootDir, checks: args.checks || checks }); },
    diff(args = {}) { return diffFromSnapshot(snap, { rootDir, files: args.files || [], maxChars: args.maxChars || 10000 }); },
    rollback() { return snap ? rollback(snap, { rootDir }) : { ok: false, restored: [], removed: [], errors: ["no snapshot"] }; },
    get snapshotState() { return snap; },
  };
}

module.exports = { snapshot, rollback, diffFromSnapshot, verifyChanges, runShell, makeSafeApplier, pruneSnapshots, listSnapshots, relSafe, CHECK_EXT };
