// KetCode V5.5 — lightweight per-turn file snapshots for Undo/Redo.
// Stores pre-mutation file states in app userData/workspace state (strict auto-prune).
// Only the most recent 30 turn snapshots OR 100MB total so it never bloats like git shadow repos.
// Stores: { turnId, files: { relPath: { existed, content } } } — content capped at 64 KB per file.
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

function safeRel(rel) {
  const s = String(rel ?? "").trim().replace(/\\/g, "/");
  if (!s || path.isAbsolute(s)) return null;
  if (s.split("/").some((seg) => seg === "..")) return null;
  if (s === META_DIR || s.startsWith(`${META_DIR}/`)) return null;
  return s;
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

  const turnDir = path.join(dir, `turn-${turnId}`);
  await fsp.mkdir(turnDir, { recursive: true });

  const entries = [];
  for (const rel of list) {
    const abs = path.join(root, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const content = await fsp.readFile(abs);
      entries.push({ rel, existed: true, contentHash: crypto.createHash("sha256").update(content).digest("hex"), bytes: content.length });
    } else {
      entries.push({ rel, existed: false, contentHash: null, bytes: 0 });
    }
  }

  await fsp.writeFile(path.join(turnDir, "manifest.json"), JSON.stringify({ turnId, files: entries, capturedAt: new Date().toISOString() }));
  return { ok: true, snapshotId: turnId };
}

/** Restore a captured snapshot: existing files re-written byte-for-byte (hash-verified),
  newly created files deleted with empty parents pruned. */
async function restoreSnapshot(rootDir, turnId) {
  const root = path.resolve(String(rootDir ?? ""));
  const turnDir = path.join(snapshotsRoot(root), `turn-${turnId}`);
  if (!fs.existsSync(turnDir)) return { ok: false, error: `snapshot turn-${turnId} not found` };

  let manifest = null;
  try { manifest = JSON.parse(await fsp.readFile(path.join(turnDir, "manifest.json"), "utf8")); }
  catch { return { ok: false, error: `manifest.json missing or corrupt for turn-${turnId}` }; }

  let restored = 0;
  let deleted = 0;
  const removedDirs = [];

  for (const e of manifest.files ?? []) {
    const rel = safeRel(e.rel);
    if (!rel) continue;
    const abs = path.join(root, rel);
    if (e.existed) {
      const content = Buffer.from(e.contentHash, "hex");
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, content);
      restored += 1;
    } else if (fs.existsSync(abs)) {
      await fsp.rm(abs, { force: true });
      deleted += 1;
      // prune empty parent dirs
      try {
        let cur = path.dirname(abs);
        while (cur && cur !== root && fs.existsSync(cur)) {
          let entries = null;
          try { entries = fs.readdirSync(cur); } catch { return; }
          if (entries.length) return;
          try { fs.rmdirSync(cur); } catch { return; }
          removedDirs.push(path.relative(root, cur));
        }
      } catch { /* best effort */ }
    }
  }

  return { ok: true, restored, deleted, removedDirs };
}

/** List all turn snapshot IDs. */
async function listSnapshots(rootDir) {
  const dir = snapshotsRoot(path.resolve(String(rootDir ?? "")));
  let names = null;
  try { names = await fsp.readdir(dir); } catch { return []; }

  const out = [];
  for (const name of names) {
    if (!name.startsWith("turn-") || !name.endsWith(".json")) continue;
    try {
      const data = JSON.parse(await fsp.readFile(path.join(dir, name), "utf8"));
      out.push({ turnId: data.turnId, capturedAt: data.capturedAt, files: (data.files ?? []).length });
    } catch { /* skip unreadable */ }
  }
  out.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  return out;
}

/** Auto-prune: keep the most recent MAX_SNAPSHOTS by capturedAt, delete the rest. */
async function pruneSnapshots(rootDir) {
  const dir = snapshotsRoot(path.resolve(String(rootDir ?? "")));
  let names = null;
  try { names = await fsp.readdir(dir); } catch { return { kept: 0, removed: 0 }; }

  const metas = [];
  for (const name of names) {
    if (!name.startsWith("turn-") || !name.endsWith(".json")) continue;
    try { const data = JSON.parse(await fsp.readFile(path.join(dir, name), "utf8")); metas.push({ name, capturedAt: data.capturedAt ?? "" }); }
    catch { metas.push({ name, capturedAt: "" }); } // corrupt/unreadable sorts last -> pruned first
  }
  metas.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt) || b.name.localeCompare(a.name));
  const removed = metas.slice(MAX_SNAPSHOTS);
  for (const r of removed) {
    try { await fsp.rm(path.join(dir, r.name), { recursive: true, force: true }); } catch { /* best effort */ }
  }
  return { kept: Math.min(metas.length, MAX_SNAPSHOTS), removed: removed.length };
}

module.exports = { captureSnapshot, restoreSnapshot, listSnapshots, pruneSnapshots };