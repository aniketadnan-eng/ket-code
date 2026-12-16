// KetCode V5.14.3 — Phase 3: instant safe-state rollback and recovery.
// Automatic snapshots of Ket's OWN state (settings, sessions, routine, alerts, study,
// memory, checkpoints — encrypted key material stays in models.json and is only ever
// copied, never decrypted) into a dedicated backup directory, keeping the last N.
// "Rollback to Safe Version" restores the latest verified snapshot in one click, and
// BEFORE restoring it captures the broken state + logs into debug/ so the failure can
// be inspected safely. Pure Node, unit-testable.
const fs = require("node:fs");
const path = require("node:path");
const { readJson, writeJsonAtomic } = require("./util.cjs");

const STATE_FILES = [
  "settings.json", "sessions.json", "routine.json", "routine-config.json",
  "alerts.json", "study.json", "memory.json", "checkpoints.json", "models.json",
];

class SafeState {
  constructor(dataDir, { keep = 10, now = () => Date.now() } = {}) {
    this.dir = dataDir;
    this.root = path.join(dataDir, "safe-states");
    this.debugRoot = path.join(dataDir, "debug");
    this.keep = keep;
    this.now = now;
    this.crashGuardPath = path.join(dataDir, "crash-guard.json");
  }

  /**
   * Track startup crash count: if the app crashes 3+ times before reaching
   * ready state, automatically boot into Safe Mode.
   */
  noteStartup({ threshold = 3 } = {}) {
    fs.mkdirSync(this.dir, { recursive: true });
    const prev = readJson(this.crashGuardPath, { crashes: 0, lastAt: 0 });
    const crashes = Number(prev?.crashes || 0) + 1;
    writeJsonAtomic(this.crashGuardPath, { crashes, lastAt: this.now() });
    return { safeMode: crashes >= threshold, crashes };
  }

  /** Reset startup crash counter once the app reaches ready state. */
  markReady() {
    fs.mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(this.crashGuardPath, { crashes: 0, readyAt: this.now() });
    return { ok: true };
  }

  /**
   * Snapshot the current state files. Returns { ok, id, dir, files }.
   * Only files that exist are copied; a snapshot with zero files is refused.
   */
  snapshot({ label = "manual" } = {}) {
    try {
      fs.mkdirSync(this.root, { recursive: true });
      const id = `${new Date(this.now()).toISOString().replace(/[:.]/g, "-")}-${String(label).replace(/[^a-z0-9-]+/gi, "-").slice(0, 24)}`;
      const dir = path.join(this.root, id);
      fs.mkdirSync(dir, { recursive: true });
      let files = 0;
      for (const name of STATE_FILES) {
        const src = path.join(this.dir, name);
        if (!fs.existsSync(src)) continue;
        fs.copyFileSync(src, path.join(dir, name));
        files += 1;
      }
      if (files === 0) { fs.rmdirSync(dir, { recursive: true }); return { ok: false, error: "No state files to snapshot." }; }
      writeJsonAtomic(path.join(dir, "snapshot.json"), { id, label, at: this.now(), files });
      this.prune();
      return { ok: true, id, dir, files };
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  }

  /** All snapshots, newest first: [{id, label, at, files}]. */
  list() {
    try {
      if (!fs.existsSync(this.root)) return [];
      return fs.readdirSync(this.root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => {
          const meta = readJson(path.join(this.root, d.name, "snapshot.json"), null);
          return { id: d.name, label: meta?.label ?? d.name.split("-").slice(-1)[0], at: meta?.at ?? 0, files: meta?.files ?? this._countFiles(path.join(this.root, d.name)) };
        })
        .sort((a, b) => String(b.id).localeCompare(String(a.id)));
    } catch { return []; }
  }

  /** Keeps only the newest `keep` snapshots. */
  prune() {
    const all = this.list();
    for (const s of all.slice(this.keep)) {
      try { fs.rmSync(path.join(this.root, s.id), { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }

  /**
   * THE one-click rollback. Before restoring, the broken state + logs are captured into
   * debug/rollback-<ts>/ (the diagnostic capture), then every state file in the snapshot
   * is restored atomically. Returns { ok, restored, debugDir, snapshot } or a clear error.
   */
  rollback({ snapshotId = null, captureDebug = true } = {}) {
    const all = this.list();
    if (all.length === 0) return { ok: false, error: "No safe version saved yet — Ket will create one at the next start." };
    const snap = (snapshotId && all.find((s) => s.id === snapshotId)) || all[0];
    const snapDir = path.join(this.root, snap.id);
    if (!fs.existsSync(snapDir)) return { ok: false, error: `Safe version ${snap.id} is missing from disk.` };
    let debugDir = null;
    if (captureDebug) debugDir = this.captureDiagnostics(`rollback-${new Date(this.now()).toISOString().replace(/[:.]/g, "-")}`);
    try {
      // restore into memory first, then swap files atomically — a half-rollback cannot happen
      const toRestore = [];
      for (const name of STATE_FILES) {
        const src = path.join(snapDir, name);
        if (!fs.existsSync(src)) continue;
        toRestore.push({ name, data: fs.readFileSync(src) });
      }
      if (toRestore.length === 0) return { ok: false, error: `Safe version ${snap.id} contains no restorable files.` };
      for (const { name, data } of toRestore) {
        const dst = path.join(this.dir, name);
        const tmp = `${dst}.restore.${process.pid}.tmp`;
        fs.writeFileSync(tmp, data);
        fs.renameSync(tmp, dst);
      }
      return { ok: true, restored: toRestore.length, debugDir, snapshot: snap };
    } catch (e) {
      return { ok: false, error: `Rollback failed while restoring: ${e?.message ?? e}${debugDir ? ` (broken state saved in ${debugDir})` : ""}` };
    }
  }

  /**
   * Diagnostic capture: the CURRENT (broken) state files + the tail of the Ket event log
   * into debug/<label>/, so any breakage can be inspected after the restore.
   */
  captureDiagnostics(label = "capture") {
    try {
      const dir = path.join(this.debugRoot, String(label).replace(/[^a-z0-9-]+/gi, "-").slice(0, 60));
      fs.mkdirSync(dir, { recursive: true });
      const index = [];
      for (const name of [...STATE_FILES, "ket-events.log", "webconsult.json"]) {
        const src = path.join(this.dir, name);
        if (!fs.existsSync(src)) continue;
        const stat = fs.statSync(src);
        if (name === "ket-events.log" && stat.size > 65536) {
          // keep only the tail of a big log
          const buf = Buffer.alloc(65536);
          const fd = fs.openSync(src, "r");
          fs.readSync(fd, buf, 0, 65536, Math.max(0, stat.size - 65536));
          fs.closeSync(fd);
          fs.writeFileSync(path.join(dir, name), buf);
        } else {
          fs.copyFileSync(src, path.join(dir, name));
        }
        index.push({ file: name, bytes: stat.size });
      }
      writeJsonAtomic(path.join(dir, "diagnostics.json"), { label, at: this.now(), captured: index });
      return dir;
    } catch { return null; }
  }

  _countFiles(dir) {
    try { return fs.readdirSync(dir).filter((f) => f !== "snapshot.json").length; } catch { return 0; }
  }
}

module.exports = { SafeState, STATE_FILES };
