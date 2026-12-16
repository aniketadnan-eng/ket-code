// KetCode V5 — self-improvement. Ket can redesign its own UI, safely:
//   1. first run copies the project source to userData/source (git-inited when git exists)
//   2. Ket edits a WORKING COPY (never the running app)
//   3. the working copy's renderer is built with the bundled esbuild and checked in an
//      offscreen window (assertions + screenshots, before/after)
//   4. review card = per-file diffs + screenshots -> Apply / Discard
//   5. Apply swaps the active renderer to the new build, keeps last-good; two failed
//      boots auto-roll back. Settings > About has a Revert button.
// Main-process changes are shown as diffs but need a rebuild — never hot-applied.
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { readJson, writeJsonAtomic, lineDiff, diffStats } = require("./util.cjs");
const { IGNORED_DIRS } = require("./tools.cjs");

const APP_FILES = ["package.json", "build_exe.ps1", "electron-builder.yml", "LICENSE", "NOTICE"];
const APP_DIRS = ["electron", "src", "scripts", "assets", "test"];

function git(args, cwd) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout ?? ""), err: err ? String(stderr ?? err.message) : "" });
    });
  });
}

class SelfImprove {
  constructor({ appPath, userData, rendererVersion = "5.0.0" }) {
    this.appPath = appPath;                 // where the app itself runs from (asar in packaged builds)
    this.sourceDir = path.join(userData, "source");
    this.workDir = path.join(userData, "selfwork");
    this.rendererDir = path.join(userData, "renderer-current");
    this.lastGoodDir = path.join(userData, "renderer-last-good");
    this.healthFile = path.join(userData, "renderer-health.json");
    this.version = rendererVersion;
  }

  // ---- source copy ----
  ensureSourceCopy() {
    const fresh = !fs.existsSync(this.sourceDir);
    if (fresh) {
      fs.mkdirSync(this.sourceDir, { recursive: true });
      for (const d of APP_DIRS) {
        const from = path.join(this.appPath, d);
        if (fs.existsSync(from)) fs.cpSync(from, path.join(this.sourceDir, d), { recursive: true, verbatimSymlinks: false });
      }
      for (const f of APP_FILES) {
        const from = path.join(this.appPath, f);
        if (fs.existsSync(from)) fs.copyFileSync(from, path.join(this.sourceDir, f));
      }
      writeJsonAtomic(path.join(this.sourceDir, "source-meta.json"), { version: this.version, copiedAt: Date.now() });
    }
    return { dir: this.sourceDir, fresh, gitReady: false, gitInitedNow: false };
  }
  async ensureGit() {
    const r = await git(["rev-parse", "--is-inside-work-tree"], this.sourceDir);
    if (r.ok) return true;
    const init = await git(["init"], this.sourceDir);
    if (!init.ok) return false;
    await git(["add", "-A"], this.sourceDir);
    await git(["-c", "user.name=Ket", "-c", "user.email=ket@local", "commit", "-m", "source copy on first run"], this.sourceDir);
    return true;
  }

  // ---- working copy ----
  async createWorkingCopy(message = "Ket: self-improvement working copy") {
    const base = this.ensureSourceCopy();
    await this.ensureGit();
    const dir = path.join(this.workDir, `w-${Date.now().toString(36)}`);
    fs.mkdirSync(dir, { recursive: true });
    for (const d of APP_DIRS.filter((x) => x !== "assets")) {
      const from = path.join(this.sourceDir, d);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(dir, d), { recursive: true });
    }
    for (const f of APP_FILES) {
      const from = path.join(this.sourceDir, f);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, f));
    }
    return { dir, base: base.dir };
  }
  /** Builds a working copy's renderer with the bundled esbuild. Returns { ok, error } */
  async buildWorking(dir, { esbuild } = {}) {
    const esm = esbuild ?? require("esbuild");
    const out = path.join(dir, "dist");
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(path.join(out, "assets"), { recursive: true });
    try {
      await esm.build({
        entryPoints: [path.join(dir, "src", "entry.jsx")],
        bundle: true, outfile: path.join(out, "app.js"),
        loader: { ".jsx": "jsx", ".js": "jsx", ".png": "file", ".svg": "file" },
        jsx: "automatic", format: "iife", target: ["chrome130"], minify: false,
        define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent",
      });
    } catch (e) { return { ok: false, error: String(e.message ?? e).slice(0, 2000) }; }
    for (const f of ["index.html", "tokens.css", "app.css", "mascot.css"]) {
      const src = path.join(dir, "src", f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(out, f));
    }
    const assets = path.join(dir, "assets");
    if (fs.existsSync(assets)) {
      for (const f of fs.readdirSync(assets)) fs.copyFileSync(path.join(assets, f), path.join(out, "assets", f));
    }
    return { ok: true, dist: out };
  }

  // ---- diff ----
  listFiles(root) {
    const out = [];
    const step = (dir, rel) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (IGNORED_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) step(full, r);
        else out.push({ rel: r, full });
      }
    };
    step(root, "");
    return out;
  }
  diffWorking(workingDir) {
    const a = new Map(this.listFiles(this.sourceDir).map((f) => [f.rel, f.full]));
    const b = new Map(this.listFiles(workingDir).map((f) => [f.rel, f.full]));
    const files = [];
    for (const [rel, bFull] of b) {
      const bText = fs.readFileSync(bFull, "utf8");
      if (!a.has(rel)) { files.push({ rel, status: "added", stats: { add: bText.split("\n").length, del: 0 }, hunks: [{ ops: bText.split("\n").slice(0, 400).map((text, i) => ({ type: "add", bLine: i + 1, text })) }] }); continue; }
      const aText = fs.readFileSync(a.get(rel), "utf8");
      if (aText === bText) continue;
      const ops = lineDiff(aText, bText, { maxLines: 5000, maxEdits: 4000 });
      files.push({ rel, status: "changed", stats: diffStats(ops), hunks: true ? require("./util.cjs").diffHunks(ops, 3) : [] });
    }
    for (const rel of a.keys()) if (!b.has(rel)) files.push({ rel, status: "deleted", stats: { add: 0, del: 1 }, hunks: [] });
    const touchesMain = files.some((f) => f.rel.startsWith("electron/"));
    return { files: files.sort((x, y) => x.rel.localeCompare(y.rel)), touchesMain, touchesRenderer: files.some((f) => f.rel.startsWith("src/")) };
  }

  // ---- apply / rollback ----
  apply(workingDir) {
    const dist = path.join(workingDir, "dist");
    if (!fs.existsSync(path.join(dist, "index.html"))) return { ok: false, error: "working copy has no dist to apply" };
    const diff = this.diffWorking(workingDir);
    const result = { ok: true, appliedRenderer: false, needsRebuild: false, mainFiles: [] };
    if (diff.touchesMain) {
      result.needsRebuild = true;
      result.mainFiles = diff.files.filter((f) => f.rel.startsWith("electron/")).map((f) => f.rel);
    }
    if (diff.touchesRenderer || fs.existsSync(path.join(dist, "app.js"))) {
      // keep the currently active custom renderer as last-good (if there is one)
      if (fs.existsSync(this.rendererDir)) {
        fs.rmSync(this.lastGoodDir, { recursive: true, force: true });
        fs.cpSync(this.rendererDir, this.lastGoodDir, { recursive: true });
      }
      fs.rmSync(this.rendererDir, { recursive: true, force: true });
      fs.cpSync(dist, this.rendererDir, { recursive: true });
      result.appliedRenderer = true;
    }
    this.recordHealth({ applied: Date.now(), failures: 0 });
    // commit the working copy so history is visible
    git(["add", "-A"], workingDir).then(async () => {
      await git(["-c", "user.name=Ket", "-c", "user.email=ket@local", "commit", "-m", result.appliedRenderer ? "Ket: applied renderer update" : "Ket: proposal (no renderer change)"], workingDir);
    });
    return result;
  }
  discard(workingDir) {
    fs.rmSync(workingDir, { recursive: true, force: true });
    return { ok: true };
  }
  /** Active renderer for main window: the applied copy, or the packaged dist. */
  activeRenderer() {
    const ok = fs.existsSync(path.join(this.rendererDir, "index.html"));
    return ok ? { dir: this.rendererDir, custom: true } : { dir: path.join(this.appPath, "dist"), custom: false };
  }
  recordHealth(patch) {
    const cur = readJson(this.healthFile, { failures: 0 });
    writeJsonAtomic(this.healthFile, { ...cur, ...patch });
  }
  recordFailure() {
    const cur = readJson(this.healthFile, { failures: 0 });
    cur.failures = (cur.failures ?? 0) + 1;
    cur.lastFailure = Date.now();
    writeJsonAtomic(this.healthFile, cur);
    if (cur.failures >= 2) {
      // rollback: restore last-good when we have one, else fall back to the shipped dist
      fs.rmSync(this.rendererDir, { recursive: true, force: true });
      if (fs.existsSync(this.lastGoodDir)) fs.cpSync(this.lastGoodDir, this.rendererDir, { recursive: true });
      this.recordHealth({ failures: 0, rolledBackAt: Date.now() });
      return { rolledBack: true, restored: fs.existsSync(this.lastGoodDir) ? "last-good" : "shipped" };
    }
    return { rolledBack: false, failures: cur.failures };
  }
  revert() {
    if (!fs.existsSync(this.lastGoodDir)) return { ok: false, error: "no last-good renderer kept" };
    fs.rmSync(this.rendererDir, { recursive: true, force: true });
    fs.cpSync(this.lastGoodDir, this.rendererDir, { recursive: true });
    this.recordHealth({ failures: 0 });
    return { ok: true };
  }
  status() {
    const work = [];
    try { for (const d of fs.readdirSync(this.workDir)) work.push({ dir: path.join(this.workDir, d), name: d }); } catch { /* none */ }
    return {
      hasSource: fs.existsSync(this.sourceDir),
      customRenderer: fs.existsSync(path.join(this.rendererDir, "index.html")),
      lastGood: fs.existsSync(this.lastGoodDir),
      work: work.slice(-5),
      health: readJson(this.healthFile, {}),
    };
  }
}

module.exports = { SelfImprove, APP_DIRS, APP_FILES };
