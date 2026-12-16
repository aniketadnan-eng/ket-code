// KetCode V6.0 - PATCH 4: Atomic snapshot checkpoints & instant rollback.
// Claude-Code / Antigravity-style safety for a NON-GIT directory: before autonomous edits we
// snapshot the exact bytes of the files about to change into <rootDir>\.ket\checkpoints\
// <timestamp>-<label>\ with a manifest.json (relative paths + SHA256 + existence flags), so a
// failed verification can be reverted cleanly — modified files are restored byte-for-byte
// (CRLF and all) and newly created files are deleted (with their empty parent dirs pruned).
// Only the most recent 20 snapshots are kept (auto-prune). The store is STRICTLY inside the
// project root; the Desktop backup folders are never touched.
"use strict";
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const MAX_CHECKPOINTS = 20; // spec: auto-prune to the most recent 20 snapshots
const META_DIR = ".ket";
const SNAP_DIR = "checkpoints";
const FILES_DIR = "files";

function sha256Buf(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }

function checkpointsRoot(rootDir) { return path.join(path.resolve(String(rootDir ?? "")), META_DIR, SNAP_DIR); }

function safeLabel(label) {
  const s = String(label ?? "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  return s || "checkpoint";
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Caller-supplied relative path -> safe normalized rel, or null when rejected.
 *  Absolute paths, any ".." component and .ket internals are refused (traversal guard). */
function safeRel(rel) {
  const s = String(rel ?? "").trim().replace(/\\/g, "/");
  if (!s || path.isAbsolute(s)) return null;
  if (s.split("/").some((seg) => seg === "..")) return null;
  if (s === META_DIR || s.startsWith(`${META_DIR}/`)) return null; // never snapshot our own store
  return s;
}

async function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2));
  await fsp.rename(tmp, file); // rename is atomic on NTFS for same-volume replaces
}

/** Remove empty parent dirs left behind when a created file is rolled back; never the root. */
function pruneEmptyDirs(dir, root, log) {
  let cur = dir;
  while (cur && cur !== root && fs.existsSync(cur)) {
    let entries = null;
    try { entries = fs.readdirSync(cur); } catch { return; }
    if (entries.length) return;
    try { fs.rmdirSync(cur); } catch { return; }
    log.push(path.relative(root, cur).replace(/\\/g, "/"));
    cur = path.dirname(cur);
  }
}

/**
 * Snapshot the CURRENT bytes of relPaths into .ket\checkpoints\<stamp>-<label>\.
 * Files that do not exist yet are recorded with existed:false so rollback deletes them.
 * Returns { ok, id, dir, files } or { ok:false, error }.
 */
async function createCheckpoint(rootDir, label, relPaths) {
  const root = path.resolve(String(rootDir ?? ""));
  if (!root || !fs.existsSync(root)) return { ok: false, error: "rootDir does not exist" };
  if (!Array.isArray(relPaths) || !relPaths.length) return { ok: false, error: "relPaths must be a non-empty array" };
  const list = relPaths.map(safeRel).filter(Boolean);
  if (!list.length) return { ok: false, error: "no valid relative paths (absolute paths, '..' and .ket internals are rejected)" };

  const dir = checkpointsRoot(root);
  await fsp.mkdir(dir, { recursive: true });
  const base = `${stamp()}-${safeLabel(label)}`;
  let id = base;
  for (let n = 2; fs.existsSync(path.join(dir, id)); n += 1) id = `${base}-${n}`;
  const target = path.join(dir, id);
  await fsp.mkdir(target, { recursive: true }); // must exist even when every file is new (nothing else creates it)

  const entries = [];
  for (const rel of list) {
    const abs = path.join(root, rel);
    const snapAbs = path.join(target, FILES_DIR, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const buf = await fsp.readFile(abs);
      await fsp.mkdir(path.dirname(snapAbs), { recursive: true });
      await fsp.writeFile(snapAbs, buf);
      entries.push({ rel, existed: true, sha256: sha256Buf(buf), bytes: buf.length });
    } else {
      entries.push({ rel, existed: false, sha256: null, bytes: 0 });
    }
  }
  await writeJsonAtomic(path.join(target, "manifest.json"), { id, label: safeLabel(label), createdAt: new Date().toISOString(), files: entries });
  await pruneCheckpoints(root); // keep disk usage tiny: most recent MAX_CHECKPOINTS only
  return { ok: true, id, dir: target, files: entries.length };
}

/**
 * Restore a checkpoint: existing files are re-written byte-for-byte (hash-verified against the
 * manifest BEFORE anything is touched — a corrupted snapshot aborts without modifying the
 * working tree), and files created after the snapshot are deleted with empty parents pruned.
 */
async function rollbackCheckpoint(rootDir, checkpointId) {
  const root = path.resolve(String(rootDir ?? ""));
  const id = String(checkpointId ?? "");
  if (!id || id.includes("..") || id.includes("/") || id.includes("\\") || path.isAbsolute(id)) {
    return { ok: false, error: "invalid checkpointId" };
  }
  const target = path.join(checkpointsRoot(root), id);
  let manifest = null;
  try { manifest = JSON.parse(await fsp.readFile(path.join(target, "manifest.json"), "utf8")); }
  catch { return { ok: false, error: `checkpoint "${id}" not found` }; }

  let restored = 0;
  let deleted = 0;
  const removedDirs = [];
  for (const e of manifest.files ?? []) {
    const rel = safeRel(e.rel);
    if (!rel) continue;
    const abs = path.join(root, rel);
    if (e.existed) {
      const snapAbs = path.join(target, FILES_DIR, rel);
      let snap = null;
      try { snap = await fsp.readFile(snapAbs); }
      catch { return { ok: false, error: `snapshot for ${rel} is missing — rollback aborted, working tree untouched` }; }
      if (sha256Buf(snap) !== e.sha256) {
        return { ok: false, error: `snapshot for ${rel} is corrupted (sha256 mismatch) — rollback aborted, working tree untouched` };
      }
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, snap);
      restored += 1;
    } else if (fs.existsSync(abs)) {
      await fsp.rm(abs, { force: true });
      deleted += 1;
      pruneEmptyDirs(path.dirname(abs), root, removedDirs);
    }
  }
  return { ok: true, id, restored, deleted, removedDirs };
}

/** Newest first: [{ id, label, createdAt, fileCount }]. Directories without a manifest are skipped. */
async function listCheckpoints(rootDir) {
  const dir = checkpointsRoot(path.resolve(String(rootDir ?? "")));
  let names = null;
  try { names = await fsp.readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    try {
      const m = JSON.parse(await fsp.readFile(path.join(dir, name, "manifest.json"), "utf8"));
      out.push({ id: m.id ?? name, label: m.label ?? "", createdAt: String(m.createdAt ?? ""), fileCount: (m.files ?? []).length });
    } catch { /* unreadable manifest — skip this directory */ }
  }
  out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return out;
}

/** Auto-prune: keep the most recent MAX_CHECKPOINTS by createdAt, delete the rest. */
async function pruneCheckpoints(rootDir) {
  const dir = checkpointsRoot(path.resolve(String(rootDir ?? "")));
  let names = null;
  try { names = await fsp.readdir(dir); } catch { return { kept: 0, removed: 0 }; }
  const metas = [];
  for (const name of names) {
    let createdAt = "";
    try { createdAt = String(JSON.parse(await fsp.readFile(path.join(dir, name, "manifest.json"), "utf8")).createdAt ?? ""); }
    catch { createdAt = ""; } // corrupt/unreadable sorts last -> pruned first
    metas.push({ name, createdAt });
  }
  metas.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
  const removed = metas.slice(MAX_CHECKPOINTS);
  for (const r of removed) {
    try { await fsp.rm(path.join(dir, r.name), { recursive: true, force: true }); } catch { /* best effort */ }
  }
  return { kept: Math.min(metas.length, MAX_CHECKPOINTS), removed: removed.length };
}

/**
 * Session checkpoint functions for save/resume across restarts.
 * Saves lightweight atomic JSON checkpoints to .ket/checkpoints/ with format:
 * { sessionId, workspace, updatedAt, messages, taskPlan, compactionCount, status }
 */

const SESSION_DIR = "sessions";

function sessionCheckpointsRoot(rootDir) { 
  return path.join(path.resolve(String(rootDir ?? "")), META_DIR, SESSION_DIR); 
}

/**
 * Save a session checkpoint atomically
 * @param {string} rootDir - Workspace root
 * @param {string} sessionId - Unique session identifier
 * @param {Object} data - { messages, taskPlan, compactionCount, status }
 * @returns {Object} - { ok, id, path }
 */
async function saveSessionCheckpoint(rootDir, sessionId, data) {
  const root = path.resolve(String(rootDir ?? ""));
  if (!root || !fs.existsSync(root)) return { ok: false, error: "rootDir does not exist" };
  if (!sessionId) return { ok: false, error: "sessionId required" };

  const dir = sessionCheckpointsRoot(root);
  await fsp.mkdir(dir, { recursive: true });
  
  const checkpoint = {
    sessionId,
    workspace: root,
    updatedAt: new Date().toISOString(),
    messages: data.messages ?? [],
    taskPlan: data.taskPlan ?? null,
    compactionCount: data.compactionCount ?? 0,
    status: data.status ?? "active",
  };

  const filePath = path.join(dir, `${sessionId}.json`);
  await writeJsonAtomic(filePath, checkpoint);
  
  return { ok: true, id: sessionId, path: filePath };
}

/**
 * Load a session checkpoint
 * @param {string} rootDir - Workspace root
 * @param {string} sessionId - Session ID to load
 * @returns {Object} - { ok, data } or { ok: false, error }
 */
async function loadSessionCheckpoint(rootDir, sessionId) {
  const root = path.resolve(String(rootDir ?? ""));
  const id = String(sessionId ?? "");
  if (!id || id.includes("..") || id.includes("/") || id.includes("\\") || path.isAbsolute(id)) {
    return { ok: false, error: "invalid sessionId" };
  }
  
  const filePath = path.join(sessionCheckpointsRoot(root), `${id}.json`);
  if (!fs.existsSync(filePath)) {
    return { ok: false, error: `session checkpoint "${id}" not found` };
  }

  try {
    const data = JSON.parse(await fsp.readFile(filePath, "utf8"));
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: `failed to load checkpoint: ${e.message}` };
  }
}

/**
 * List all session checkpoints
 * @param {string} rootDir - Workspace root
 * @returns {Array} - Array of { sessionId, workspace, updatedAt, status }
 */
async function listSessionCheckpoints(rootDir) {
  const dir = sessionCheckpointsRoot(path.resolve(String(rootDir ?? "")));
  let names = null;
  try { names = await fsp.readdir(dir); } catch { return []; }
  
  const out = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const data = JSON.parse(await fsp.readFile(path.join(dir, name), "utf8"));
      out.push({
        sessionId: data.sessionId ?? name.replace(".json", ""),
        workspace: data.workspace ?? "",
        updatedAt: data.updatedAt ?? "",
        status: data.status ?? "unknown",
        messageCount: (data.messages ?? []).length,
        compactionCount: data.compactionCount ?? 0,
      });
    } catch { /* skip unreadable */ }
  }
  
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return out;
}

/**
 * Delete a session checkpoint
 * @param {string} rootDir - Workspace root
 * @param {string} sessionId - Session ID to delete
 * @returns {Object} - { ok, deleted }
 */
async function deleteSessionCheckpoint(rootDir, sessionId) {
  const id = String(sessionId ?? "");
  if (!id || id.includes("..") || id.includes("/") || id.includes("\\") || path.isAbsolute(id)) {
    return { ok: false, error: "invalid sessionId" };
  }
  
  const filePath = path.join(sessionCheckpointsRoot(rootDir), `${id}.json`);
  try {
    await fsp.rm(filePath, { force: true });
    return { ok: true, deleted: true };
  } catch {
    return { ok: false, error: "checkpoint not found" };
  }
}

module.exports = { 
  createCheckpoint, 
  rollbackCheckpoint, 
  listCheckpoints, 
  pruneCheckpoints, 
  MAX_CHECKPOINTS, 
  sha256Buf,
  // Session checkpoint functions
  saveSessionCheckpoint,
  loadSessionCheckpoint,
  listSessionCheckpoints,
  deleteSessionCheckpoint,
};