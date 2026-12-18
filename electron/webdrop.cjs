// KetCode V5.14.5 — webdrop: the on-disk half of the attachment round trip.
// Files the user pastes/attaches in Ket Code / Ket Study are saved to
// data/webdrop/ (the record of what went out), and the media a web AI sends
// BACK (an edited image, a generated file) is saved to data/webmedia/ so the
// chat can show and open them. Pure Node (no Electron), fully testable: the
// shell-side open path lives in main.cjs behind a containment check.

const fs = require("node:fs");
const path = require("node:path");
const { writeAtomic } = require("./util.cjs");

const MAX_FILE_BYTES = 8 * 1024 * 1024;   // 8 MB per file, decoded

/** A safe single file name: no path separators, no traversal, no junk, capped. */
function sanitizeName(name, fallback = "file") {
  let n = String(name ?? "")
    .split(/[\\/]/).pop()                       // drop any path parts
    .replace(/[^\w .()+-]/g, "_")               // filesystem-safe characters only
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+/, "");                     // no leading dots/spaces
  if (!n || n === "." || n === "..") n = fallback;
  return n.slice(0, 80);
}

/** Writes one base64 payload into root/<dir> with a unique, safe name. */
function saveB64(dataDir, { name, mime, b64 }, { sub = "webdrop", prefix = "u-", maxBytes = MAX_FILE_BYTES } = {}) {
  try {
    const clean = sanitizeName(name, `${prefix}file`);
    const buf = Buffer.from(String(b64 ?? ""), "base64");
    if (!buf.length) return { ok: false, error: "That file looks empty." };
    if (buf.length > maxBytes) return { ok: false, error: `That file is too big (${Math.round(buf.length / 1024)} KB — at most ${Math.round(maxBytes / 1024)} KB).` };
    const root = path.join(dataDir, sub);
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, `${prefix}${Date.now().toString(36)}-${clean}`);
    writeAtomic(file, buf);
    return { ok: true, file, name: clean, mime: String(mime ?? "application/octet-stream"), bytes: buf.length };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

/** True when child is root itself or inside root (path traversal guard). */
function isInside(root, child) {
  const r = path.resolve(String(root ?? ""));
  const c = path.resolve(String(child ?? ""));
  return c === r || c.startsWith(r + path.sep);
}

module.exports = { sanitizeName, saveB64, isInside, MAX_FILE_BYTES };
