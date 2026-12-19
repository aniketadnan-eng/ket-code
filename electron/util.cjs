// KetCode V5 — small shared helpers. Pure Node, no Electron, so every module can be unit-tested.
const fs = require("node:fs");
const path = require("node:path");

const pad2 = (n) => String(n).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// ---- JSON files -------------------------------------------------------------
/** Reads JSON; a corrupt file is kept as *.corrupt and the fallback is returned. */
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) {
    if (e instanceof SyntaxError) { try { fs.copyFileSync(file, `${file}.corrupt`); } catch { /* best effort */ } }
    return typeof fallback === "function" ? fallback() : fallback;
  }
}
/** Writes JSON via a temp file + rename so a crash never leaves a half-written file. */
function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, file);
}
/** Writes bytes/text via temp + rename so a crash never leaves a truncated file. */
function writeAtomic(file, data, encoding = "utf8") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, encoding);
  fs.renameSync(tmp, file);
}
/** Object merge for settings patches: plain objects merge, everything else is replaced. */
function deepMerge(base, patch) {
  if (Array.isArray(patch)) return patch.slice();
  if (typeof patch !== "object" || patch === null || typeof base !== "object" || base === null || Array.isArray(base)) return patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = deepMerge(base[k], v);
  return out;
}

// ---- dates (all LOCAL time; the V4 code used toUTC() dates, which broke "today" in the morning) ----
function dayKey(d = new Date()) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function fromDayKey(key, h = 0, m = 0) {
  const [y, mo, d] = String(key).split("-").map(Number);
  return new Date(y, mo - 1, d, h, m, 0, 0);
}
function minutesOfDay(d = new Date()) { return d.getHours() * 60 + d.getMinutes(); }
function fmtClock(min) {
  if (min == null || !Number.isFinite(min)) return "";
  const h = Math.floor(min / 60) % 24, m = min % 60, ap = h >= 12 ? "PM" : "AM";
  return `${h % 12 || 12}:${pad2(m)} ${ap}`;
}
function fmtDuration(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}
function fmtTime(d) { return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
/** "6:08 PM" / "Today 6:08 PM" / "Tomorrow 9:00 AM" / "Tue 11:10 AM" / "Dec 2, 9:00 AM". */
function fmtWhen(ms, now = Date.now()) {
  const d = new Date(ms), n = new Date(now);
  const t = fmtTime(d);
  const dayDiff = Math.round((fromDayKey(dayKey(d)).getTime() - fromDayKey(dayKey(n)).getTime()) / 86400000);
  if (dayDiff === 0) return t;
  if (dayDiff === 1) return `Tomorrow ${t}`;
  if (dayDiff === -1) return `Yesterday ${t}`;
  if (dayDiff > 1 && dayDiff < 7) return `${WEEKDAYS[d.getDay()].slice(0, 3)} ${t}`;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${t}`;
}

/** "9:30", "9:30 AM", "6:08pm", "18:00", "0930", "6.08 pm" -> minutes since midnight, or null. */
function parseClock(input) {
  const s = String(input ?? "").trim().toLowerCase().replace(/\./g, "");
  const m = s.match(/^(\d{1,2})(?::(\d{2})|(\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] != null ? Number(m[2]) : m[3] != null ? Number(m[3]) : 0;
  const ap = m[4];
  if (ap) { if (h < 1 || h > 12) return null; h = h % 12 + (ap === "pm" ? 12 : 0); }
  if (h > 24 || min > 59 || (h === 24 && min !== 0)) return null;
  return h * 60 + min;
}

/**
 * Parses when something should happen. Accepts ISO 8601, "in 5 minutes", "in 2 hours",
 * "now", "6:08 PM", "6:08 PM today|tomorrow", "tomorrow at 9", "tue 11:10", "next friday 5pm".
 * Returns epoch ms or null. `now` is a Date (injectable clock).
 */
function parseWhen(input, now = new Date()) {
  const s = String(input ?? "").trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}(T|\s)/.test(s)) { const t = Date.parse(s); return Number.isNaN(t) ? null : t; }
  if (/^now$/i.test(s)) return now.getTime();
  const rel = s.match(/^in\s+(\d+(?:\.\d+)?)\s*(second|sec|s|minute|min|hour|hr|h|day|d)s?$/i);
  if (rel) {
    const n = Number(rel[1]), unit = rel[2].toLowerCase();
    const mult = unit.startsWith("s") ? 1e3 : unit.startsWith("m") ? 6e4 : unit.startsWith("h") ? 36e5 : 864e5;
    return now.getTime() + n * mult;
  }
  const m = s.match(/^(?:(today|tomorrow|tonight|(?:next\s+)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*)\s*(?:at|@)?\s*)?(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?)$/i);
  if (!m) return null;
  const min = parseClock(m[3]);
  if (min == null) return null;
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  d.setHours(Math.floor(min / 60), min % 60, 0, 0);
  const word = (m[1] || "").toLowerCase();
  if (word.startsWith("tomorrow") || word.startsWith("tonight")) d.setDate(d.getDate() + 1);
  else if (m[2]) {
    const target = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(m[2].toLowerCase());
    let delta = (target - d.getDay() + 7) % 7;
    if (/^next/.test(word) || delta === 0) { if (/^next/.test(word)) delta = delta || 7; else if (d.getTime() + min * 60000 < now.getTime()) delta = 7; }
    d.setDate(d.getDate() + delta);
  } else if (!word.startsWith("today") && d.getTime() < now.getTime()) return null; // bare time already passed today is ambiguous
  return d.getTime();
}

// ---- misc ---------------------------------------------------------------------
const uid = (prefix = "id") => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function humanBytes(n) {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n || 1) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}
/** Truncates in the middle so both the start and the end of long output stay readable. */
function truncate(str, max = 20000) {
  const s = String(str ?? "");
  if (s.length <= max) return s;
  const head = Math.ceil(max * 0.7), tail = Math.floor(max * 0.25);
  return `${s.slice(0, head)}\n… [${(s.length - head - tail).toLocaleString()} characters truncated] …\n${s.slice(-tail)}`;
}
/**
 * Caps a single tool output (read_file / search_files / run_command) so one oversized result cannot
 * blow out local context or force a cold ~60s prefill on the local engine. Keeps a readable head +
 * tail and an ACTIONABLE marker that tells the model to re-run with a narrower range instead of
 * guessing at the missing middle. Distinct from truncate(): the marker is a hint to the model, not
 * just a count.
 */
function capToolOutput(text, max = 12000) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  const head = Math.ceil(max * 0.7), tail = Math.floor(max * 0.25);
  const n = s.length - head - tail;
  return `${s.slice(0, head)}\n[truncated ${n.toLocaleString()} chars — showing head + tail; read a specific line range or re-run with an offset to inspect omitted output]\n${s.slice(-tail)}`;
}
function safeFileName(name) { return String(name).replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "item"; }

// ---- line diff (Myers) ---------------------------------------------------------
function splitLines(text) {
  const t = String(text ?? "");
  if (t === "") return [];
  const lines = t.split(/\r\n|\n|\r/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}
/**
 * Line diff: [{type:'same'|'add'|'del', aLine?, bLine?, text}] in file order (1-based line numbers).
 * Very different or huge files fall back to "everything removed, everything added".
 */
function lineDiff(aText, bText, { maxLines = 3000, maxEdits = 1500 } = {}) {
  const a = splitLines(aText), b = splitLines(bText);
  const n = a.length, m = b.length;
  const plain = () => [
    ...a.map((text, i) => ({ type: "del", aLine: i + 1, text })),
    ...b.map((text, i) => ({ type: "add", bLine: i + 1, text })),
  ];
  if (n > maxLines || m > maxLines || n + m > maxEdits * 2) return plain();
  const trace = [];
  const v = new Map([[1, 0]]);
  let found = -1;
  outer: for (let d = 0; d <= maxEdits; d += 1) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      const left = v.get(k - 1) ?? -1, right = v.get(k + 1) ?? -1;
      let x = k === -d || (k !== d && left < right) ? right : left + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1; }
      v.set(k, x);
      if (x >= n && y >= m) { found = d; break outer; }
    }
  }
  if (found < 0) return plain();
  const ops = [];
  let x = n, y = m;
  for (let d = found; d >= 0; d -= 1) {
    const vv = trace[d], k = x - y;
    const left = vv.get(k - 1) ?? -1, right = vv.get(k + 1) ?? -1;
    const prevK = k === -d || (k !== d && left < right) ? k + 1 : k - 1;
    const prevX = vv.get(prevK) ?? 0, prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x -= 1; y -= 1; ops.push({ type: "same", aLine: x, bLine: y, text: a[x] }); }
    if (d > 0) {
      if (x === prevX) { y -= 1; ops.push({ type: "add", bLine: y, text: b[y] }); }
      else { x -= 1; ops.push({ type: "del", aLine: x, text: a[x] }); }
    }
  }
  return ops.reverse();
}
function diffStats(ops) {
  const out = { add: 0, del: 0 };
  for (const o of ops) if (o.type === "add") out.add += 1; else if (o.type === "del") out.del += 1;
  return out;
}
/** Groups diff ops into hunks with `context` lines around changes (for review cards). */
function diffHunks(ops, context = 3) {
  const hunks = [];
  let cur = null, sinceChange = Infinity;
  ops.forEach((op, i) => {
    if (op.type === "same") {
      sinceChange += 1;
      if (cur && sinceChange > context * 2) { cur = null; }
      else if (cur) cur.ops.push(op);
      return;
    }
    if (!cur) {
      cur = { ops: ops.slice(Math.max(0, i - context), i) };
      hunks.push(cur);
    }
    cur.ops.push(op);
    sinceChange = 0;
  });
  return hunks.map((h) => ({ ops: h.ops.slice(0, h.ops.length - Math.max(0, sinceChange - context)) }));
}

module.exports = {
  pad2, MONTHS, WEEKDAYS, readJson, writeJsonAtomic, writeAtomic, deepMerge,
  dayKey, fromDayKey, minutesOfDay, fmtClock, fmtDuration, fmtTime, fmtWhen, parseClock, parseWhen,
  uid, clamp, sleep, deferred, humanBytes, truncate, capToolOutput, safeFileName,
  splitLines, lineDiff, diffStats, diffHunks,
};
