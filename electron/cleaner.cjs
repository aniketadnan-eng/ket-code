// KetCode V4.1 — conservative Windows "clean my laptop" engine (electron/cleaner.cjs).
// Two phases: scan() is a dry run that never deletes anything; clean() deletes, but
// re-checks age + containment immediately before every removal (time may pass between
// scan and clean). Hard safety rules (these are the point of the module):
//   - never follow or delete symlinks/junctions/reparse points (junctions report as
//     symlinks in fs.lstat on Windows): they are counted as skipped, the junction
//     itself is kept and its target is never touched;
//   - never delete a category root, only entries strictly inside it — containment is
//     checked before every delete (resolved target must start with resolved root + sep);
//   - files younger than minAgeMs are never touched in age-based categories;
//   - locked/in-use files (EPERM/EBUSY/ENOTEMPTY/EACCES) are counted as skipped, never
//     fatal; special files (anything not a regular file or a real directory) are skipped;
//   - every external command goes through the injectable run(); scan() only ever issues
//     read-only commands (recycle-bin size probe, dev-cache dir queries).
// opts = { env, now, minAgeMs, roots, run, fsImpl } makes every path and command
// injectable so the unit tests run on temp dirs only and never touch the real machine.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DEPTH = 40;
const LOCKED = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);
const THUMB_RE = /^(?:thumbcache_|iconcache_).+\.db$/i;

const CATEGORIES = [
  { id: "userTemp", name: "Temporary files", defaultOn: true, age: true },
  { id: "winTemp", name: "Windows temp", defaultOn: true, age: true },
  { id: "crashDumps", name: "Crash dumps & error reports", defaultOn: true, age: true },
  { id: "recycleBin", name: "Recycle Bin", defaultOn: true },
  { id: "thumbCache", name: "Thumbnail cache", defaultOn: false, match: THUMB_RE },
  { id: "browserCache", name: "Browser caches", defaultOn: false },
  { id: "devCaches", name: "Dev caches (npm, pip, uv)", defaultOn: false },
];

// Read-only commands — scan() may call run() with these and nothing else. The recycle
// probe uses Shell.Application NameSpace(10) item sizes; emptying uses the Windows
// PowerShell 5.1 built-in Clear-RecycleBin, best effort.
const PS = "powershell.exe -NoProfile -Command";
const RECYCLE_SIZE_CMD = `${PS} "$s=New-Object -ComObject Shell.Application; $n=0; $b=0; if($s){ $f=$s.NameSpace(10); if($f){ foreach($i in $f.Items()){ $n++; try{ $b+=[long]$i.Size }catch{} } } }; Write-Output $n; Write-Output $b"`;
const RECYCLE_EMPTY_CMD = `${PS} "Clear-RecycleBin -Force -ErrorAction SilentlyContinue"`;

// Dev caches are cleaned by the tools' own commands, never by walking their dirs.
const DEV_TOOLS = [
  { key: "npm", dirCmd: "npm config get cache", sub: "_cacache", cleanCmd: "npm cache clean --force" },
  { key: "pip", dirCmd: "python -m pip cache dir", sub: null, cleanCmd: "python -m pip cache purge" },
  { key: "uv", dirCmd: "uv cache dir", sub: null, cleanCmd: "uv cache clean" },
];

function defaultRun(cmd) {
  return new Promise((resolve, reject) => {
    childProcess.exec(cmd, { encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message || err).trim()));
      else resolve(String(stdout).trim());
    });
  });
}

function normFs(opts) {
  if (!opts.fsImpl) return fs.promises;
  return opts.fsImpl.promises || opts.fsImpl;
}

// Resolve + dedupe (TEMP and TMP are usually the same dir; Windows is case-insensitive).
function uniq(list) {
  const seen = new Set();
  const out = [];
  for (const p of list) {
    if (!p) continue;
    const r = path.resolve(p);
    const k = r.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(r); }
  }
  return out;
}

function envRoots(id, env) {
  const la = env.LOCALAPPDATA || "";
  const win = env.WINDIR || "C:\\Windows";
  switch (id) {
    case "userTemp": return uniq([env.TEMP, env.TMP]);
    case "winTemp": return uniq([path.join(win, "Temp")]);
    case "crashDumps": return uniq([path.join(la, "CrashDumps"), path.join(la, "Microsoft", "Windows", "WER")]);
    case "thumbCache": return uniq([path.join(la, "Microsoft", "Windows", "Explorer")]);
    default: return [];
  }
}

// Only the exact browser cache subfolders — never a whole profile dir.
async function browserCacheRoots(env, fsp) {
  const la = env.LOCALAPPDATA || "";
  const bases = [
    [path.join(la, "Google", "Chrome", "User Data"), ["Cache", "Code Cache"]],
    [path.join(la, "Microsoft", "Edge", "User Data"), ["Cache", "Code Cache"]],
    [path.join(la, "Mozilla", "Firefox", "Profiles"), ["cache2"]],
  ];
  const out = [];
  for (const [base, subs] of bases) {
    let ents;
    try { ents = await fsp.readdir(base, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue; // never walk a junction "profile"
      for (const s of subs) out.push(path.join(base, e.name, s));
    }
  }
  return out;
}

// Containment: the resolved target must sit strictly inside the resolved root.
function contained(target, root) {
  const lo = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const r = path.resolve(root);
  const t = path.resolve(target);
  return lo(t).startsWith(lo(r) + path.sep);
}

function newAcc() { return { files: 0, bytes: 0, locked: 0, errors: [], dirs: [] }; }

async function walk(fsp, ctx, dir, depth) {
  if (depth > MAX_DEPTH) return;
  let ents;
  try { ents = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (e) {
    if (e.code === "ENOENT") return;
    if (LOCKED.has(e.code)) { ctx.acc.locked += 1; return; }
    ctx.acc.errors.push(`${e.code || "ERR"}: ${dir}`);
    return;
  }
  for (const ent of ents) {
    const full = path.join(dir, ent.name);
    let st;
    try { st = await fsp.lstat(full); }
    catch (e) {
      if (e.code === "ENOENT") continue;
      if (LOCKED.has(e.code)) { ctx.acc.locked += 1; continue; }
      ctx.acc.errors.push(`${e.code || "ERR"}: ${full}`);
      continue;
    }
    if (st.isSymbolicLink()) { ctx.acc.locked += 1; continue; } // reparse point: skip, keep
    if (st.isDirectory()) { ctx.acc.dirs.push(full); await walk(fsp, ctx, full, depth + 1); continue; }
    if (!st.isFile()) { ctx.acc.locked += 1; continue; } // special file: skip, keep
    if (ctx.match && !ctx.match.test(ent.name)) continue;
    if (ctx.age && st.mtimeMs > ctx.now - ctx.minAgeMs) continue; // too fresh: keep
    ctx.acc.files += 1;
    ctx.acc.bytes += st.size;
    if (!ctx.remove) continue;
    // Re-checked at delete time: containment + age may have changed since the scan.
    if (!contained(full, ctx.root)) {
      ctx.acc.files -= 1; ctx.acc.bytes -= st.size;
      ctx.acc.errors.push(`outside root: ${full}`);
      continue;
    }
    try { await fsp.unlink(full); }
    catch (e) {
      ctx.acc.files -= 1; ctx.acc.bytes -= st.size;
      if (e.code === "ENOENT") continue;
      if (LOCKED.has(e.code)) { ctx.acc.locked += 1; continue; }
      ctx.acc.errors.push(`${e.code || "ERR"}: ${full}`);
    }
  }
}

// Best effort: remove directories that are empty at delete time (deepest first), but
// never the root itself and never anything that still holds files.
async function dropEmptyDirs(fsp, ctx) {
  const dirs = [...ctx.acc.dirs].sort((a, b) => b.length - a.length);
  for (const d of dirs) {
    if (!contained(d, ctx.root)) continue;
    let inner;
    try { inner = await fsp.readdir(d); }
    catch { continue; } // unreadable: already counted once during the walk
    if (inner.length > 0) continue;
    try { await fsp.rmdir(d); }
    catch (e) {
      if (e.code === "ENOTEMPTY" || e.code === "ENOENT") continue;
      if (LOCKED.has(e.code)) ctx.acc.locked += 1;
    }
  }
}

async function fsCategory(cat, env, opts, fsp, remove) {
  const acc = newAcc();
  const override = opts.roots && opts.roots[cat.id];
  const roots = override ? uniq(Array.isArray(override) ? override : [override])
    : cat.id === "browserCache" ? await browserCacheRoots(env, fsp)
    : envRoots(cat.id, env);
  for (const root of roots) {
    const ctx = { acc, root, match: cat.match || null, age: !!cat.age, now: opts.now, minAgeMs: opts.minAgeMs, remove };
    await walk(fsp, ctx, root, 0);
    if (remove) await dropEmptyDirs(fsp, ctx);
  }
  return acc;
}

function parseRecycle(out) {
  const nums = String(out || "").trim().split(/\r?\n/).map((l) => l.trim()).filter((l) => /^\d+$/.test(l));
  if (nums.length < 2) return null;
  return { files: Number(nums[nums.length - 2]), bytes: Number(nums[nums.length - 1]) };
}

async function recycleCategory(run, remove) {
  const rep = { files: 0, bytes: 0, locked: 0, errors: [] };
  let size = null;
  try { size = parseRecycle(await run(RECYCLE_SIZE_CMD)); }
  catch (e) { rep.errors.push(`recycle bin size: ${String(e.message || e).trim()}`); }
  if (!size && rep.errors.length === 0) rep.errors.push("recycle bin size: unparsable output");
  if (size) { rep.files = size.files; rep.bytes = size.bytes; }
  if (remove && rep.errors.length === 0) {
    try { await run(RECYCLE_EMPTY_CMD); }
    catch (e) {
      rep.errors.push(`empty recycle bin: ${String(e.message || e).trim()}`);
      rep.files = 0; rep.bytes = 0; // nothing counts as freed unless the clear succeeded
    }
  }
  return rep;
}

async function measureDev(fsp, tool, run, opts) {
  const dir = String(await run(tool.dirCmd)).trim().split(/\r?\n/).pop().trim();
  if (!dir) throw new Error("empty cache dir");
  const root = tool.sub ? path.join(dir, tool.sub) : dir;
  const acc = newAcc();
  const ctx = { acc, root, match: null, age: false, now: opts.now, minAgeMs: opts.minAgeMs, remove: false };
  await walk(fsp, ctx, root, 0);
  return { files: acc.files, bytes: acc.bytes };
}

async function devCategory(fsp, run, opts, remove) {
  const rep = { files: 0, bytes: 0, locked: 0, errors: [] };
  for (const tool of DEV_TOOLS) {
    let before;
    try { before = await measureDev(fsp, tool, run, opts); }
    catch (e) { rep.errors.push(`${tool.key}: ${String(e.message || e).trim()}`); continue; }
    if (!remove) { rep.files += before.files; rep.bytes += before.bytes; continue; }
    let cmdErr = null;
    try { await run(tool.cleanCmd); }
    catch (e) { cmdErr = String(e.message || e).trim(); }
    let after = { files: 0, bytes: 0 };
    try { after = await measureDev(fsp, tool, run, opts); }
    catch { /* cache dir gone entirely counts as fully cleaned */ }
    rep.files += Math.max(0, before.files - after.files);
    rep.bytes += Math.max(0, before.bytes - after.bytes);
    if (cmdErr) rep.errors.push(`${tool.key}: ${cmdErr}`);
  }
  return rep;
}

function checkIds(categoryIds) {
  for (const id of categoryIds) {
    if (!CATEGORIES.some((c) => c.id === id)) throw new Error(`unknown category: ${id}`);
  }
}

function baseOpts(opts) {
  return { ...opts, now: opts.now ?? Date.now(), minAgeMs: opts.minAgeMs ?? DAY_MS };
}

// DRY RUN ONLY — never deletes anything; run() is only called with read-only commands.
async function scan(categoryIds, opts = {}) {
  checkIds(categoryIds);
  const env = opts.env || process.env;
  const fsp = normFs(opts);
  const o = baseOpts(opts);
  const run = opts.run || defaultRun;
  const out = [];
  for (const id of categoryIds) {
    const cat = CATEGORIES.find((c) => c.id === id);
    const rep = { id, name: cat.name, files: 0, bytes: 0, locked: 0 };
    try {
      let r;
      if (cat.id === "recycleBin") r = await recycleCategory(run, false);
      else if (cat.id === "devCaches") r = await devCategory(fsp, run, o, false);
      else r = await fsCategory(cat, env, o, fsp, false);
      rep.files = r.files; rep.bytes = r.bytes; rep.locked = r.locked;
      if (r.errors.length > 0) rep.error = r.errors.join("; ");
    } catch (e) { rep.error = String(e.message || e); }
    out.push(rep);
  }
  return out;
}

// Deleting phase — age and containment are re-checked right before each removal, and a
// failing run() is reported per category, never thrown.
async function clean(categoryIds, opts = {}) {
  checkIds(categoryIds);
  const env = opts.env || process.env;
  const fsp = normFs(opts);
  const o = baseOpts(opts);
  const run = opts.run || defaultRun;
  const out = [];
  for (const id of categoryIds) {
    const cat = CATEGORIES.find((c) => c.id === id);
    const rep = { id, name: cat.name, filesRemoved: 0, bytesFreed: 0, skippedLocked: 0, errors: [] };
    try {
      let r;
      if (cat.id === "recycleBin") r = await recycleCategory(run, true);
      else if (cat.id === "devCaches") r = await devCategory(fsp, run, o, true);
      else r = await fsCategory(cat, env, o, fsp, true);
      rep.filesRemoved = r.files; rep.bytesFreed = r.bytes; rep.skippedLocked = r.locked;
      rep.errors = r.errors;
    } catch (e) { rep.errors.push(String(e.message || e)); }
    out.push(rep);
  }
  return out;
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  const f1 = (x) => { const s = x.toFixed(1); return s.endsWith(".0") ? s.slice(0, -2) : s; };
  const kb = n / 1024;
  const mb = kb / 1024;
  if (mb >= 1024) return `${f1(mb / 1024)} GB`;
  if (mb >= 1) return `${mb >= 10 ? Math.round(mb) : f1(mb)} MB`;
  return `${kb >= 10 ? Math.round(kb) : f1(kb)} KB`;
}

// Short human text, e.g. "Removed 1,204 files, freed 312 MB (3 categories)".
function summarize(report) {
  const cleanMode = report.length > 0 && Object.prototype.hasOwnProperty.call(report[0], "filesRemoved");
  let files = 0;
  let bytes = 0;
  let cats = 0;
  let errs = 0;
  for (const r of report) {
    const f = cleanMode ? r.filesRemoved : r.files;
    const b = cleanMode ? r.bytesFreed : r.bytes;
    files += f;
    bytes += b;
    errs += cleanMode ? r.errors.length : (r.error ? 1 : 0);
    if (f > 0) cats += 1;
  }
  const nf = (x) => x.toLocaleString("en-US");
  const head = cleanMode
    ? `Removed ${nf(files)} files, freed ${fmtBytes(bytes)} (${cats} ${cats === 1 ? "category" : "categories"})`
    : `Found ${nf(files)} files, ${fmtBytes(bytes)} across ${nf(report.length)} categories (dry run, nothing deleted)`;
  return errs > 0 ? `${head} - ${errs} ${errs === 1 ? "error" : "errors"}` : head;
}

module.exports = { CATEGORIES, scan, clean, summarize };
