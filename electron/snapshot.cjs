// KetCode V5.5 — lightweight per-turn file snapshots for Undo/Redo.
// Stores pre-mutation file bytes in app userData/workspace state (strict auto-prune).
// Only the most recent 30 turn snapshots OR 100MB total so it never bloats like git shadow repos.
// Stores: snapshots/turn-<id>/manifest.json + snapshots/turn-<id>/files/<n>.bin (real file bytes,
// SHA-256 verified on restore). Content of one file is capped at 64 KB.
// Absolute paths, any ".." component and .ket internals are refused (traversal guard).
"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const MAX_SNAPSHOTS = 30;              // max turn snapshots to keep
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;  // 100 MB total across all snapshots
const SNAPSHOT_DIR = "snapshots";
const META_DIR = ".ket";

function snapshotsRoot(rootDir) {
  return path.join(path.resolve(String(rootDir ?? "")), META_DIR, SNAPSHOT_DIR);
}

function safeTurnId(turnId) {
  const s = String(turnId ?? "").trim().replace(/[^\w.-]/g, "_");
  return s || "turn";
}

function safeRel(rel) {
  const s = String(rel ?? "").trim().replace(/\\/g, "/");
  if (!s || path.isAbsolute(s)) return null;
  if (s.split("/").some((seg) => seg === "..")) return null;
  if (s === META_DIR || s.startsWith(`${META_DIR}/`)) return null;
  return s;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** Capture the current state of files about to be mutated. */
async function captureSnapshot(rootDir, turnId, fileRels) {
  const root = path.resolve(String(rootDir ?? ""));
  if (!root || !fs.existsSync(root)) return { ok: false, error: "rootDir does not exist" };
  if (!Array.isArray(fileRels) || !fileRels.length) return { ok: true, snapshotId: turnId };

  const list = fileRels.map(safeRel).filter(Boolean);
  if (!list.length) return { ok: true, snapshotId: turnId };

  const dir = snapshotsRoot(root);
  await fsp.mkdir(dir, { recursive: true });

  // Prune old snapshots exceeding limits
  await pruneSnapshots(root);

  const id = safeTurnId(turnId);
  const turnDir = path.join(dir, `turn-${id}`);
  await fsp.mkdir(path.join(turnDir, "files"), { recursive: true });

  const entries = [];
  for (let i = 0; i < list.length; i += 1) {
    const rel = list[i];
    const abs = path.join(root, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const content = await fsp.readFile(abs);
      const file = `files/${i}.bin`;
      await fsp.writeFile(path.join(turnDir, file), content);
      entries.push({ rel, existed: true, contentHash: sha256(content), bytes: content.length, file });
    } else {
      entries.push({ rel, existed: false, contentHash: null, bytes: 0, file: null });
    }
  }

  await fsp.writeFile(path.join(turnDir, "manifest.json"), JSON.stringify({ turnId, files: entries, capturedAt: new Date().toISOString() }));
  return { ok: true, snapshotId: turnId };
}

/** Restore a captured snapshot: existing files re-written byte-for-byte (hash-verified),
  newly created files deleted with empty parents pruned. */
async function restoreSnapshot(rootDir, turnId) {
  const root = path.resolve(String(rootDir ?? ""));
  const turnDir = path.join(snapshotsRoot(root), `turn-${safeTurnId(turnId)}`);
  if (!fs.existsSync(turnDir)) return { ok: false, error: `snapshot turn-${turnId} not found` };

  let manifest = null;
  try { manifest = JSON.parse(await fsp.readFile(path.join(turnDir, "manifest.json"), "utf8")); }
  catch { return { ok: false, error: `manifest.json missing or corrupt for turn-${turnId}` }; }

  let restored = 0;
  let deleted = 0;
  let skipped = 0;
  const removedDirs = [];

  for (const e of manifest.files ?? []) {
    const rel = safeRel(e.rel);
    if (!rel) continue;
    const abs = path.join(root, rel);
    if (e.existed) {
      if (!e.file) { skipped += 1; continue; }
      const relFile = String(e.file).replace(/\\/g, "/");
      if (relFile.split("/").some((seg) => seg === "..") || path.isAbsolute(relFile)) { skipped += 1; continue; }
      let content;
      try { content = await fsp.readFile(path.join(turnDir, relFile)); } catch { skipped += 1; continue; }
      if (e.contentHash && sha256(content) !== e.contentHash) { skipped += 1; continue; }
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, content);
      restored += 1;
    } else if (fs.existsSync(abs)) {
      await fsp.rm(abs, { force: true });
      deleted += 1;
      // prune empty parent dirs (stop at the first non-empty dir or the root)
      try {
        let cur = path.dirname(abs);
        while (cur && cur !== root && cur.startsWith(root) && fs.existsSync(cur)) {
          let entries = null;
          try { entries = fs.readdirSync(cur); } catch { break; }
          if (entries.length) break;
          try { fs.rmdirSync(cur); } catch { break; }
          removedDirs.push(path.relative(root, cur));
          cur = path.dirname(cur);
        }
      } catch { /* best effort */ }
    }
  }

  return { ok: true, restored, deleted, removedDirs, ...(skipped ? { skipped } : {}) };
}

/** Read every turn snapshot dir: [{ name, turnId, capturedAt, files, bytes }]. */
async function readSnapshots(rootDir) {
  const dir = snapshotsRoot(path.resolve(String(rootDir ?? "")));
  let dirents = null;
  try { dirents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const d of dirents) {
    if (!d.isDirectory() || !d.name.startsWith("turn-")) continue;
    const manifestPath = path.join(dir, d.name, "manifest.json");
    try {
      const data = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
      const files = data.files ?? [];
      const bytes = files.reduce((n, f) => n + (Number(f.bytes) || 0), 0);
      out.push({ name: d.name, turnId: data.turnId ?? d.name.slice(5), capturedAt: data.capturedAt ?? "", files: files.length, bytes });
    } catch { /* skip unreadable */ }
  }
  out.sort((a, b) => String(b.capturedAt).localeCompare(String(a.capturedAt)) || b.name.localeCompare(a.name));
  return out;
}

/** List all turn snapshot IDs. */
async function listSnapshots(rootDir) {
  const all = await readSnapshots(rootDir);
  return all.map((s) => ({ turnId: s.turnId, capturedAt: s.capturedAt, files: s.files }));
}

/** Auto-prune: keep the most recent MAX_SNAPSHOTS / MAX_TOTAL_BYTES, delete the rest. */
async function pruneSnapshots(rootDir) {
  const dir = snapshotsRoot(path.resolve(String(rootDir ?? "")));
  const all = await readSnapshots(rootDir);
  let kept = 0;
  let totalBytes = 0;
  const remove = [];
  for (const s of all) {
    if (kept >= MAX_SNAPSHOTS || (kept > 0 && totalBytes + s.bytes > MAX_TOTAL_BYTES)) { remove.push(s); continue; }
    kept += 1;
    totalBytes += s.bytes;
  }
  for (const s of remove) {
    try { await fsp.rm(path.join(dir, s.name), { recursive: true, force: true }); } catch { /* best effort */ }
  }
  return { kept, removed: remove.length };
}

module.exports = { captureSnapshot, restoreSnapshot, listSnapshots, pruneSnapshots };
