'use strict';

/**
 * Hash-anchored file editing.
 *
 * Weak / local models drift when they edit by "text search + replace": line
 * numbers shift, the old text no longer matches after an earlier edit, and a
 * stale match silently corrupts an unrelated region. This module makes edits
 * deterministic by anchoring each edit to a source line via a content hash.
 *
 * Contract with the model
 * ------------------------
 * Every edit references one source line as `{N:H8}` where:
 *   N  = 1-based line number *within the window the model was shown*
 *   H8 = first 8 hex chars of md5(trimRight(line)) of that exact line
 * The model also supplies `old` (the block it wants to replace; its first line
 * is the anchored line) and `new` (the replacement block). A batch is applied
 * atomically: every anchor is validated against the CURRENT file before any
 * write happens. If any hash is stale we reject the whole batch and write
 * nothing (no partial edits). Valid edits are spliced bottom-up so earlier
 * (higher-line) edits never invalidate the line indices of lower edits.
 */

const fs = require('fs');

function anchorHash(line) {
  const s = String(line).replace(/\r\n/g, '\n').replace(/\s+$/g, '');
  const h = require('crypto').createHash('md5').update(s, 'utf8').digest('hex');
  return h.slice(0, 8);
}

// Accepts "12:ab12cd34" -> { line: 12, hash: "ab12cd34" } or null.
function parseAnchor(token) {
  if (typeof token !== 'string') return null;
  const m = token.match(/^(\d{1,9}):([0-9a-f]{8})$/i);
  if (!m) return null;
  const line = parseInt(m[1], 10);
  if (!Number.isFinite(line) || line < 1) return null;
  return { line, hash: m[2].toLowerCase() };
}

function splitLines(text) {
  return String(text).replace(/\r\n/g, '\n').split('\n');
}

/**
 * Validate + apply a batch of hash-anchored edits against an array of lines.
 * Pure: never touches the filesystem. Returns a result object.
 *
 * @param {string[]} lines      current file lines (no trailing-empty artifacts)
 * @param {Array} edits         [{ anchor, old, new }]
 * @param {object} [opts]
 * @param {number} [opts.windowStart=1] 1-based line number of lines[0]
 * @returns {{ok:boolean, applied:number, total:number, lines?:string[],
 *            stale?:Array, error?:string, rejected?:boolean}}
 */
function applyHashEdits(lines, edits, opts = {}) {
  const list = Array.isArray(lines) ? lines : splitLines(String(lines ?? ''));
  const windowStart = Number(opts.windowStart) > 0 ? Number(opts.windowStart) : 1;
  const batch = Array.isArray(edits) ? edits : [];
  const total = batch.length;

  if (total === 0) {
    return { ok: true, applied: 0, total: 0, lines: list, stale: [] };
  }

  const resolved = [];
  const stale = [];

  for (let i = 0; i < batch.length; i += 1) {
    const e = batch[i];
    const anchor = parseAnchor(e && e.anchor);
    if (!anchor) {
      stale.push({ index: i, reason: 'malformed-anchor', anchor: e && e.anchor });
      continue;
    }
    // window line N -> absolute file line (1-based) -> 0-based index
    const absIdx = windowStart + anchor.line - 2;
    if (absIdx < 0 || absIdx >= list.length) {
      stale.push({ index: i, reason: 'out-of-range', line: anchor.line, absLine: absIdx + 1 });
      continue;
    }
    const currentLine = list[absIdx];
    if (anchorHash(currentLine) !== anchor.hash) {
      stale.push({
        index: i,
        reason: 'stale-hash',
        line: anchor.line,
        absLine: absIdx + 1,
        expected: anchor.hash,
        actual: anchorHash(currentLine),
        preview: String(currentLine).slice(0, 80),
      });
      continue;
    }

    // Locate the anchored line WITHIN the provided `old` block (models may
    // include a couple of context lines above the anchor). The first hash
    // match inside `old` is treated as the true replacement start.
    const oldLines = splitLines(e.old == null ? '' : e.old);
    let k = 0;
    for (; k < oldLines.length; k += 1) {
      if (anchorHash(oldLines[k]) === anchor.hash) break;
    }
    const offset = k < oldLines.length ? k : 0;
    // `old` may include context lines above the anchored line, so the block
    // starts `offset` lines above the anchored line.
    const effStart = absIdx - offset;
    if (effStart < 0) {
      stale.push({ index: i, reason: 'context-out-of-range', line: anchor.line, absLine: absIdx + 1 });
      continue;
    }
    const newLines = splitLines(e.new == null ? '' : e.new);

    resolved.push({
      index: i,
      effStart,
      oldLen: oldLines.length,
      newLines,
      // sanity: the anchored line itself must match at absIdx
      anchoredOk: absIdx < list.length && anchorHash(list[absIdx]) === anchor.hash,
    });
  }

  if (stale.length > 0) {
    return {
      ok: false,
      rejected: true,
      applied: 0,
      total,
      stale,
      lines: list,
      error: `Rejected ${stale.length}/${total} edit(s): stale or malformed anchor.`,
    };
  }

  const working = list.slice();
  // Bottom-up: highest line index first so earlier splices never shift indices.
  resolved
    .slice()
    .sort((a, b) => b.effStart - a.effStart)
    .forEach((r) => {
      working.splice(r.effStart, r.oldLen, ...r.newLines);
    });

  return {
    ok: true,
    applied: resolved.length,
    total,
    lines: working,
    stale: [],
  };
}

/**
 * Prepend `{N:H8}` anchors to each line of a window so the model can reference
 * them. `windowStart` is the 1-based file line of `content`'s first line.
 * This is the read-side enabler; the agent layer decides when to use it.
 */
function withLineAnchors(content, windowStart = 1, opts = {}) {
  const ctx = Number(opts.context) > 0 ? Number(opts.context) : 1;
  const lines = splitLines(content);
  const out = lines.map((ln, i) => {
    const abs = windowStart + i;
    const n = abs - windowStart + 1; // line within window
    const h = anchorHash(ln);
    return `{${n}:${h}} ${ln}`;
  });
  return { text: out.join('\n'), windowStart, count: lines.length, context: ctx };
}

/**
 * Filesystem entry point used by the tool gateway's edit_file branch when the
 * model submits `edits` (hash-anchored). Mirrors executeEditFile's result shape.
 */
function executeHashEdits(filePath, args = {}, opts = {}) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return { ok: false, error: `Cannot read file: ${err && err.message ? err.message : String(err)}` };
  }
  const lines = splitLines(content);
  const windowStart = Number(args.windowStart) > 0 ? Number(args.windowStart) : 1;
  const result = applyHashEdits(lines, args.edits, { windowStart });
  if (!result.ok) {
    return { ok: false, rejected: true, applied: 0, total: result.total, stale: result.stale, error: result.error };
  }
  const joined = result.lines.join('\n');
  try {
    fs.writeFileSync(filePath, joined, 'utf8');
  } catch (err) {
    return { ok: false, error: `Cannot write file: ${err && err.message ? err.message : String(err)}` };
  }
  return {
    ok: true,
    applied: result.applied,
    total: result.total,
    stale: [],
    path: filePath,
  };
}

module.exports = {
  anchorHash,
  parseAnchor,
  splitLines,
  applyHashEdits,
  withLineAnchors,
  executeHashEdits,
};
