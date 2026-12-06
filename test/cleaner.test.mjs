// KetCode V4.1 — cleaner engine tests (vitest). Safety (§6): temp dirs only — every
// category runs with injected roots/env pointing at dirs created by mkdtemp, and every
// external command goes through a stubbed run(). Nothing on the real machine is deleted.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const { CATEGORIES, scan, clean, summarize } = require(path.join(appRoot, "electron", "cleaner.cjs"));

const HOUR = 3600 * 1000;
const MIN_AGE = 24 * HOUR;
const NOW = 1_700_000_000_000; // fixed "now" so ages are deterministic

function workDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

function touch(file, bytes, mtime) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes, 0x61), "utf8");
  fs.utimesSync(file, new Date(mtime), new Date(mtime));
}

const base = (extra) => ({ now: NOW, minAgeMs: MIN_AGE, ...extra });

// fsImpl whose unlink throws the given code for one file (locked-file simulation).
function busyFs(file, code) {
  const real = fs.promises;
  return {
    readdir: (...a) => real.readdir(...a),
    lstat: (...a) => real.lstat(...a),
    rmdir: (...a) => real.rmdir(...a),
    unlink: async (f) => {
      if (path.resolve(f) === path.resolve(file)) { const e = new Error(`${code}: resource busy`); e.code = code; throw e; }
      return real.unlink(f);
    },
  };
}

// fsImpl whose readdir throws for one dir (unreadable dir simulation).
function deniedFs(dir) {
  const real = fs.promises;
  return {
    lstat: (...a) => real.lstat(...a),
    unlink: (...a) => real.unlink(...a),
    rmdir: (...a) => real.rmdir(...a),
    readdir: async (d, o) => {
      if (path.resolve(d) === path.resolve(dir)) { const e = new Error("EACCES: denied"); e.code = "EACCES"; throw e; }
      return real.readdir(d, o);
    },
  };
}

// Stub run(): first matching needle answers, calls are recorded for assertions.
function stubRun(map) {
  const calls = [];
  const run = async (cmd) => {
    calls.push(cmd);
    for (const [needle, answer] of map) if (cmd.includes(needle)) return answer(cmd);
    throw new Error(`unexpected command: ${cmd}`);
  };
  run.calls = calls;
  return run;
}

describe("CATEGORIES", () => {
  it("exposes the seven documented categories with the right defaults", () => {
    expect(CATEGORIES.map((c) => c.id)).toEqual(
      ["userTemp", "winTemp", "crashDumps", "recycleBin", "thumbCache", "browserCache", "devCaches"],
    );
    expect(CATEGORIES.filter((c) => c.defaultOn).map((c) => c.id))
      .toEqual(["userTemp", "winTemp", "crashDumps", "recycleBin"]);
  });

  it("rejects unknown category ids", async () => {
    await expect(scan(["nope"], base())).rejects.toThrow(/unknown category/i);
  });
});

describe("scan/clean: age filter, empty dirs, roots kept", () => {
  it("removes old files, keeps fresh ones, never deletes the root", async () => {
    const root = workDir("ket-clean-age-");
    touch(path.join(root, "old.txt"), 100, NOW - 48 * HOUR);
    touch(path.join(root, "fresh.txt"), 10, NOW - 1 * HOUR);
    touch(path.join(root, "sub", "deep", "old2.txt"), 50, NOW - 72 * HOUR);
    const s = await scan(["userTemp"], base({ roots: { userTemp: root } }));
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ id: "userTemp", name: "Temporary files", files: 2, bytes: 150, locked: 0 });
    const c = await clean(["userTemp"], base({ roots: { userTemp: root } }));
    expect(c[0].filesRemoved).toBe(2);
    expect(c[0].bytesFreed).toBe(150);
    expect(c[0].skippedLocked).toBe(0);
    expect(c[0].errors).toEqual([]);
    expect(fs.existsSync(path.join(root, "fresh.txt"))).toBe(true);
    expect(fs.existsSync(path.join(root, "old.txt"))).toBe(false);
    expect(fs.existsSync(root)).toBe(true); // root itself is never deleted
    rm(root);
  });

  it("removes empty dirs left behind but keeps dirs holding fresh files", async () => {
    const root = workDir("ket-clean-dirs-");
    touch(path.join(root, "gone", "old.txt"), 10, NOW - 48 * HOUR);
    touch(path.join(root, "stay", "fresh.txt"), 10, NOW - 1 * HOUR);
    fs.mkdirSync(path.join(root, "already-empty"));
    const c = await clean(["userTemp"], base({ roots: { userTemp: root } }));
    expect(fs.existsSync(path.join(root, "gone"))).toBe(false);
    expect(fs.existsSync(path.join(root, "already-empty"))).toBe(false);
    expect(fs.existsSync(path.join(root, "stay", "fresh.txt"))).toBe(true);
    expect(fs.existsSync(root)).toBe(true);
    rm(root);
  });

  it("clean re-checks age right before deleting (now may have advanced)", async () => {
    const root = workDir("ket-clean-recheck-");
    const file = path.join(root, "x.txt");
    touch(file, 10, NOW - 48 * HOUR);
    const s = await scan(["userTemp"], base({ roots: { userTemp: root } }));
    expect(s[0].files).toBe(1);
    touch(file, 10, NOW + 1.5 * HOUR); // something rewrote it just before clean runs
    const c = await clean(["userTemp"], { roots: { userTemp: root }, now: NOW + 2 * HOUR, minAgeMs: MIN_AGE });
    expect(c[0].filesRemoved).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
    rm(root);
  });

  it("userTemp reads TEMP and TMP from the injected env and dedupes them", async () => {
    const a = workDir("ket-clean-tmpa-");
    const b = workDir("ket-clean-tmpb-");
    touch(path.join(a, "old1.txt"), 10, NOW - 48 * HOUR);
    touch(path.join(b, "old2.txt"), 10, NOW - 48 * HOUR);
    const same = await scan(["userTemp"], base({ env: { TEMP: a, TMP: a } }));
    expect(same[0].files).toBe(1); // TEMP == TMP -> counted once
    const both = await scan(["userTemp"], base({ env: { TEMP: a, TMP: b } }));
    expect(both[0].files).toBe(2);
    rm(a); rm(b);
  });
});

describe("safety: junctions, locked files, unreadable dirs", () => {
  it("never follows or deletes a junction pointing outside the root", async () => {
    const root = workDir("ket-clean-junc-");
    const outside = workDir("ket-clean-outside-");
    touch(path.join(outside, "keep.txt"), 20, NOW - 48 * HOUR);
    touch(path.join(root, "old.txt"), 30, NOW - 48 * HOUR);
    fs.symlinkSync(outside, path.join(root, "junc"), "junction");
    const s = await scan(["userTemp"], base({ roots: { userTemp: root } }));
    expect(s[0].files).toBe(1); // keep.txt is NOT walked through the junction
    expect(s[0].bytes).toBe(30);
    expect(s[0].locked).toBe(1); // the junction itself is counted as skipped
    const c = await clean(["userTemp"], base({ roots: { userTemp: root } }));
    expect(c[0].filesRemoved).toBe(1);
    expect(fs.existsSync(path.join(root, "junc"))).toBe(true); // junction kept, never deleted
    expect(fs.lstatSync(path.join(root, "junc")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(outside, "keep.txt"))).toBe(true); // target untouched
    rm(root); rm(outside);
  });

  it("counts a locked file as skippedLocked and keeps it", async () => {
    const root = workDir("ket-clean-lock-");
    const locked = path.join(root, "locked.bin");
    touch(locked, 40, NOW - 48 * HOUR);
    touch(path.join(root, "free.txt"), 8, NOW - 48 * HOUR);
    const c = await clean(["userTemp"], base({ roots: { userTemp: root }, fsImpl: busyFs(locked, "EBUSY") }));
    expect(c[0].filesRemoved).toBe(1);
    expect(c[0].bytesFreed).toBe(8);
    expect(c[0].skippedLocked).toBe(1);
    expect(c[0].errors).toEqual([]);
    expect(fs.existsSync(locked)).toBe(true);
    rm(root);
  });

  it("winTemp: an unreadable dir is counted, never thrown (best effort)", async () => {
    const root = workDir("ket-clean-winperm-");
    const denied = path.join(root, "denied");
    touch(path.join(denied, "x"), 10, NOW - 48 * HOUR);
    touch(path.join(root, "old.txt"), 10, NOW - 48 * HOUR);
    const c = await clean(["winTemp"], base({ roots: { winTemp: root }, fsImpl: deniedFs(denied) }));
    expect(c[0].skippedLocked).toBe(1);
    expect(c[0].filesRemoved).toBe(1);
    expect(c[0].errors).toEqual([]);
    expect(fs.existsSync(path.join(denied, "x"))).toBe(true);
    rm(root);
  });
});

describe("run-based categories (stubbed run)", () => {
  it("recycleBin: size probe in scan, emptied only in clean", async () => {
    const run = stubRun([
      ["NameSpace(10)", () => "3\n4096"],
      ["Clear-RecycleBin", () => ""],
    ]);
    const s = await scan(["recycleBin"], base({ run }));
    expect(s[0]).toMatchObject({ files: 3, bytes: 4096, locked: 0 });
    expect(s[0].error).toBeUndefined();
    expect(run.calls.every((c) => !c.includes("Clear-RecycleBin"))).toBe(true); // scan is read-only
    run.calls.length = 0;
    const c = await clean(["recycleBin"], base({ run }));
    expect(c[0].filesRemoved).toBe(3);
    expect(c[0].bytesFreed).toBe(4096);
    expect(c[0].errors).toEqual([]);
    expect(run.calls.some((x) => x.includes("Clear-RecycleBin -Force"))).toBe(true);
  });

  it("a failing run() is reported per category, never thrown", async () => {
    const run = async () => { throw new Error("powershell blew up"); };
    const s = await scan(["recycleBin", "devCaches"], base({ run }));
    expect(s[0].error).toContain("powershell blew up");
    expect(s[0].files).toBe(0);
    expect(s[1].error).toContain("npm: powershell blew up");
    const c = await clean(["recycleBin"], base({ run }));
    expect(c[0].filesRemoved).toBe(0);
    expect(c[0].bytesFreed).toBe(0);
    expect(c[0].errors[0]).toContain("powershell blew up");
  });

  it("devCaches: sizes from tool-provided dirs, cleaned via the tool's own command", async () => {
    const npm = workDir("ket-dev-npm-");
    const pip = workDir("ket-dev-pip-");
    const uv = workDir("ket-dev-uv-");
    touch(path.join(npm, "_cacache", "a"), 10, NOW - 1 * HOUR);
    touch(path.join(npm, "_cacache", "b"), 20, NOW - 1 * HOUR);
    touch(path.join(pip, "p"), 5, NOW - 1 * HOUR);
    touch(path.join(uv, "u"), 7, NOW - 1 * HOUR);
    const run = stubRun([
      ["npm config get cache", () => npm],
      ["python -m pip cache dir", () => pip],
      ["uv cache dir", () => uv],
      ["npm cache clean", () => { rm(path.join(npm, "_cacache")); return ""; }], // simulate the tool
      ["pip cache purge", () => { rm(pip); return ""; }],
      ["uv cache clean", () => { rm(uv); return ""; }],
    ]);
    const s = await scan(["devCaches"], base({ run }));
    expect(s[0].files).toBe(4);
    expect(s[0].bytes).toBe(42);
    expect(run.calls.every((c) => !c.includes("clean") && !c.includes("purge"))).toBe(true); // scan read-only
    const c = await clean(["devCaches"], base({ run }));
    expect(c[0].filesRemoved).toBe(4);
    expect(c[0].bytesFreed).toBe(42);
    expect(c[0].errors).toEqual([]);
    expect(run.calls.filter((x) => x.includes("npm cache clean --force") || x.includes("cache purge") || x.includes("uv cache clean")).length).toBe(3);
    rm(npm); rm(pip); rm(uv);
  });
});

describe("cache categories", () => {
  it("thumbCache: only thumbcache_/iconcache_ .db files; locked dbs are skipped", async () => {
    const root = workDir("ket-clean-thumb-");
    const locked = path.join(root, "thumbcache_001.db");
    touch(locked, 500, NOW - 48 * HOUR);
    touch(path.join(root, "iconcache_002.db"), 300, NOW - 48 * HOUR);
    touch(path.join(root, "unrelated.txt"), 10, NOW - 48 * HOUR);
    const s = await scan(["thumbCache"], base({ roots: { thumbCache: root } }));
    expect(s[0].files).toBe(2);
    expect(s[0].bytes).toBe(800);
    const c = await clean(["thumbCache"], base({ roots: { thumbCache: root }, fsImpl: busyFs(locked, "EBUSY") }));
    expect(c[0].filesRemoved).toBe(1);
    expect(c[0].skippedLocked).toBe(1);
    expect(fs.existsSync(locked)).toBe(true); // usually locked by Explorer: never forced
    expect(fs.existsSync(path.join(root, "iconcache_002.db"))).toBe(false);
    expect(fs.existsSync(path.join(root, "unrelated.txt"))).toBe(true);
    rm(root);
  });

  it("browserCache: only exact cache subfolders, never the whole profile", async () => {
    const la = workDir("ket-clean-la-");
    const chrome = path.join(la, "Google", "Chrome", "User Data", "Default");
    touch(path.join(chrome, "Cache", "c1"), 10, NOW - 1 * HOUR);
    touch(path.join(chrome, "Code Cache", "c2"), 20, NOW - 1 * HOUR);
    touch(path.join(chrome, "Cookies"), 5, NOW - 1 * HOUR); // profile data: must not count
    touch(path.join(la, "Microsoft", "Edge", "User Data", "Profile 1", "Cache", "e1"), 15, NOW - 1 * HOUR);
    touch(path.join(la, "Mozilla", "Firefox", "Profiles", "abc.def", "cache2", "f1"), 30, NOW - 1 * HOUR);
    const s = await scan(["browserCache"], base({ env: { LOCALAPPDATA: la } }));
    expect(s[0].files).toBe(4);
    expect(s[0].bytes).toBe(75);
    const c = await clean(["browserCache"], base({ env: { LOCALAPPDATA: la } }));
    expect(c[0].filesRemoved).toBe(4);
    expect(fs.existsSync(path.join(chrome, "Cookies"))).toBe(true);
    expect(fs.existsSync(path.join(chrome, "Cache"))).toBe(true); // cache dir root kept
    rm(la);
  });

  it("crashDumps and winTemp resolve from the injected env; missing dirs are fine", async () => {
    const la = workDir("ket-clean-cd-");
    const win = workDir("ket-clean-windir-");
    touch(path.join(la, "CrashDumps", "a.dmp"), 10, NOW - 48 * HOUR);
    touch(path.join(la, "Microsoft", "Windows", "WER", "ReportArchive", "b"), 10, NOW - 48 * HOUR);
    touch(path.join(win, "Temp", "c.tmp"), 10, NOW - 48 * HOUR);
    const s = await scan(["crashDumps", "winTemp"], base({ env: { LOCALAPPDATA: la, WINDIR: win } }));
    expect(s[0].files).toBe(2);
    expect(s[1].files).toBe(1);
    rm(la); rm(win);
  });
});

describe("summarize", () => {
  it("formats a clean report like the spec example", () => {
    const rep = [
      { id: "a", name: "A", filesRemoved: 1204, bytesFreed: 312 * 1024 * 1024, skippedLocked: 0, errors: [] },
      { id: "b", name: "B", filesRemoved: 0, bytesFreed: 0, skippedLocked: 0, errors: [] },
      { id: "c", name: "C", filesRemoved: 1, bytesFreed: 2048, skippedLocked: 0, errors: [] },
    ];
    expect(summarize(rep)).toBe("Removed 1,205 files, freed 312 MB (2 categories)");
  });

  it("formats a scan report and appends error counts", () => {
    const rep = [
      { id: "a", name: "A", files: 10, bytes: 512, locked: 0 },
      { id: "b", name: "B", files: 0, bytes: 0, locked: 1, error: "boom" },
    ];
    const t = summarize(rep);
    expect(t).toContain("Found 10 files");
    expect(t).toContain("dry run");
    expect(t).toContain("1 error");
  });
});
