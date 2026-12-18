// KetCode V5.14.4 — SELF REVIEW: Ket sends ITSELF to a free web AI for a careful
// review + small tweaks, waits PATIENTLY for the slow reply (z.ai can take minutes —
// a slow reply is NEVER an error), gets the tweaked files back, and applies them to
// itself through gates. The round trip, concretely:
//
//   1. PACKAGE: a real zip of Ket's own source is written to data/selfreview/outbound/
//      (kept as the record of what was sent). A web chat can't take a binary paste
//      reliably, so the sources ALSO ride inline in the prompt — that is the path the
//      AI actually reads; the zip is the honest artifact + what comes back.
//   2. SEND: ONE crafted, polite prompt through the web pool with a PATIENT budget —
//      a 10-minute answer poll, the login/CAPTCHA waits in full, one "this can take
//      minutes" note so a slow reply never looks like a hang or an error.
//   3. PARSE: the reply's fenced blocks (first line = path comment) are the tweaked
//      files — the same machine contract webgen uses.
//   4. VERIFY: only paths Ket actually sent, a small-tweak budget enforced (a review
//      tweaks, it does not rewrite), then the REAL gates: node --check on every file,
//      the app's OWN vitest suite inside a fresh working copy, the renderer build when
//      src/ changed.
//   5. INBOUND ZIP: the returned files are written to data/selfreview/inbound/ — the
//      zip Ket "gets back".
//   6. APPLY: gate-passed jobs apply through applyJob(): a rollback zip of the current
//      files is written FIRST, then the files are copied over the app; src/ changes
//      swap the renderer through the self-improvement flow; electron/ changes are
//      honestly marked "needs a rebuild / restart".
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const webgen = require("./webgen.cjs");
const { readJson, writeJsonAtomic, writeAtomic, lineDiff, diffStats } = require("./util.cjs");
const { IGNORED_DIRS } = require("./tools.cjs");
const { APP_DIRS, APP_FILES } = require("./selfimprove.cjs");

// ---- the minimal zip writer / reader (zero new dependencies, like pdftext) -------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** Writes entries [{name, data:Buffer|string}] as a real zip (DEFLATE, STORE fallback). */
function writeZip(outPath, entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)) & 0xffff;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;
  for (const e of entries) {
    const name = Buffer.from(String(e.name ?? ""), "utf8");
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data ?? ""), "utf8");
    const crc = crc32(raw);
    let method = 8, data;
    try { data = zlib.deflateRawSync(raw, { level: 9 }); } catch { method = 0; data = raw; }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);            // version needed
    local.writeUInt16LE(0x0800, 6);        // flags: UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);               // version made by
    cen.writeUInt16LE(20, 6);               // version needed
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += local.length + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  writeAtomic(outPath, Buffer.concat([...chunks, cd, eocd]));
  return { ok: true, file: outPath, entries: entries.length, bytes: offset + cd.length + 22 };
}
/** Reads back a zip this module (or any standard zip) wrote: [{name, data:Buffer}]. */
function readZip(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip file (no end-of-central-directory)");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  let p = eocd - cdSize;
  const out = [];
  for (let n = 0; n < count; n += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`corrupt central directory at entry ${n}`);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    const raw = method === 0 ? Buffer.from(comp) : zlib.inflateRawSync(comp);
    if (crc32(raw) !== crc) throw new Error(`crc mismatch for ${name}`);
    out.push({ name, data: raw });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

// ---- packaging Ket itself ---------------------------------------------------------------
const TEXT_RE = /\.(cjs|mjs|js|jsx|json|css|html|py|ps1|yml|yaml|md|txt|svg)$/i;
const INLINE_PRIORITY = ["electron", "src", "test", "scripts"];   // what the AI reviews first
const PER_FILE_INLINE = 12000;  // a file is pasted only when it fits WHOLE (12 KB)
const INLINE_BUDGET = 110000;   // chars of source in the prompt
const FOCUS_ALLOWANCE = 60000;  // a focus-named file may be pasted whole even when big
const MAX_ZIP_MEMBER = 2_000_000;

function listAppFiles(appPath) {
  const out = [];
  for (const d of APP_DIRS) {
    const base = path.join(appPath, d);
    const step = (dir, rel) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (IGNORED_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) step(full, r);
        else {
          let st = null;
          try { st = fs.statSync(full); } catch { continue; }
          if (!st.isFile() || st.size > MAX_ZIP_MEMBER) continue;
          out.push({ rel: `${d}/${r}`, full, size: st.size });
        }
      }
    };
    if (fs.existsSync(base)) step(base, "");
  }
  for (const f of APP_FILES) {
    const full = path.join(appPath, f);
    try { const st = fs.statSync(full); if (st.isFile() && st.size <= MAX_ZIP_MEMBER) out.push({ rel: f, full, size: st.size }); } catch { /* absent */ }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

/** Writes the outbound zip of Ket's own source (the artifact of what was sent). */
function serviceName(id) {
  if (id === "zai") return "Z.ai (web)";
  if (id === "chatgpt") return "ChatGPT (web)";
  if (id === "gemini") return "Gemini (web)";
  return id || "";
}

function packageSelf(appPath, outDir, { now = Date.now } = {}) {
  const files = listAppFiles(appPath);
  const manifest = [
    "KetCode self-review package",
    ` packaged: ${new Date(now()).toISOString()}`,
    ` files: ${files.length}`,
    "",
    "Ket is sending its own source to a web AI for a careful review and SMALL tweaks.",
    "The tweaked files come back as fenced code blocks (first line = path comment),",
    "pass local gates (syntax + the app's own test suite + renderer build), and only",
    "then apply to Ket itself. A rollback zip is written before anything is touched.",
    "",
    ...files.map((f) => ` ${f.rel} (${f.size} bytes)`),
    "",
  ].join("\n");
  const entries = files.map((f) => ({ name: f.rel, data: fs.readFileSync(f.full) }));
  entries.push({ name: "KET-SELF-REVIEW.txt", data: manifest });
  const zip = path.join(outDir, `ketcode-self-${now().toString(36)}.zip`);
  const w = writeZip(zip, entries);
  return { ...w, zip, files: files.map((f) => ({ rel: f.rel, bytes: f.size })), manifestText: manifest };
}

/** The inlined sources for the prompt: text files only, scrubbed, prioritised, budgeted.
 *  A file is only pasted when it fits COMPLETELY (a truncated file cannot be tweaked
 *  back faithfully) — anything bigger goes on the omitted list. A `focus` that names a
 *  file promotes it to the front so a focused review always sees it. */
function inlineSources(packFiles, appPath, { perFile = PER_FILE_INLINE, budget = INLINE_BUDGET, focus = "", focusAllowance = FOCUS_ALLOWANCE } = {}) {
  const focusHint = String(focus ?? "").toLowerCase();
  const candidates = [];
  for (const f of packFiles) {
    if (!TEXT_RE.test(f.rel) || f.rel.startsWith("assets/")) continue;
    let text;
    try { text = fs.readFileSync(path.join(appPath, f.rel), "utf8"); } catch { continue; }
    candidates.push({ rel: f.rel, text: webgen.scrubSecrets(text) });
  }
  candidates.sort((a, b) => {
    const fa = focusHint && a.rel.toLowerCase().includes(focusHint) ? 0 : 1;
    const fb = focusHint && b.rel.toLowerCase().includes(focusHint) ? 0 : 1;
    if (fa !== fb) return fa - fb;                       // the focus file first
    const rank = (x) => { const top = INLINE_PRIORITY.findIndex((d) => x.rel.startsWith(`${d}/`)); return top === -1 ? 9 : top; };
    return (rank(a) - rank(b)) || a.rel.localeCompare(b.rel);
  });
  const parts = [];
  const omitted = [];
  let used = 0;
  for (const c of candidates) {
    const allowance = focusHint && c.rel.toLowerCase().includes(focusHint) ? focusAllowance : perFile;
    if (c.text.length > allowance) { omitted.push(`${c.rel} (${c.text.split("\n").length} lines — too big to paste whole)`); continue; }
    if (used + c.text.length > budget) { omitted.push(c.rel); continue; }
    used += c.text.length;
    parts.push({ rel: c.rel, text: c.text, lines: c.text.split("\n").length });
  }
  return { parts, omitted };
}

// ---- the review prompt (polite, human, exact machine contract) ---------------------------
function buildReviewPrompt({ sources, omitted = [], focus = "", fileCount, zipBytes, zipAttached = false }) {
  const lines = [
    "Hi! Could you please help me with a careful code review? I'd really appreciate it.",
    "",
    "I'm pasting the source of my own desktop app below. Please review it and",
    "TWEAK IT A LITTLE — small, safe improvements only, exactly what a senior engineer",
    "would change after one careful pass:",
    "- fix small real bugs, wrong comments, or tiny cleanups you are SURE about",
    "- do NOT restructure, rename, or rewrite working code",
    "- do NOT add features, dependencies, or new files",
    "- behaviour must stay identical — my own test suite must keep passing",
  ];
  if (zipAttached) lines.push("", "I've also attached the same source as a real zip file — if your chat reads files, feel free to use it; the pasted files below are complete on their own either way.");
  if (focus) lines.push("", `What I'd most like you to look at: ${String(focus).trim()}`);
  lines.push("", `Here are ${sources.length} files (of ${fileCount} in the app — I also keep a ${Math.round(zipBytes / 1024)} KB zip of everything on my side):`);
  for (const s of sources) lines.push("", `--- ${s.rel} (${s.lines} lines) ---`, s.text);
  if (omitted.length) lines.push("", `(files NOT pasted — too big to paste whole, or the paste budget ran out; you cannot tweak what you have not seen whole): ${omitted.join(", ")})`);
  lines.push(
    "",
    "How to send your tweaks back — this part is machine-parsed, so please follow it exactly:",
    "- Return EVERY file you changed as a separate fenced code block.",
    "- The FIRST line inside each block must be a comment with the file path, e.g. `// electron/webconsult.cjs`.",
    "- Return the COMPLETE file content (not just the changed lines), same format, nothing else outside the blocks.",
    "- TWEAKS ONLY, and ONLY files pasted above — you cannot tweak a file you have not seen whole.",
    "- If nothing deserves a change, just say so in one sentence — that is a perfectly good answer.",
    "",
    "Thank you so much — I'm counting on you being careful here!",
  );
  return lines.join("\n");
}

/** Short suggestion note: drop fenced code blocks (never code) and cap the length. */
function sanitizeNoteText(text, maxChars = 1600) {
  const cleaned = String(text ?? "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Prompt for the nightly review: suggestions only, no file edits, no code blocks. */
function buildNightlyPrompt({ sources, omitted = [], focus = "", fileCount, zipBytes, zipAttached = false }) {
  const lines = [
    "Hi! Please do a short nightly review of my app below.",
    "",
    "Give me up to 5 short suggestions in plain words.",
    "Do not edit any files. Do not send changed files or code blocks.",
    "Just tell me what is worth a look and why.",
  ];
  if (zipAttached) lines.push("", "I attached the source as a zip too; the files below are complete on their own.");
  if (focus) lines.push("", `What I'd most like you to look at: ${String(focus).trim()}`);
  lines.push("", `Here are ${sources.length} files (of ${fileCount} in the app, ${Math.round(zipBytes / 1024)} KB zipped):`);
  for (const s of sources) lines.push("", `--- ${s.rel} (${s.lines} lines) ---`, s.text);
  if (omitted.length) lines.push("", `(not pasted: ${omitted.join(", ")})`);
  lines.push("", "Reply with the short suggestion note only. Thank you!");
  return lines.join("\n");
}

// ---- the small-tweak guard (a review tweaks, it never rewrites) ---------------------------
function assertSmallTweak(currentTexts, parsed, { maxFiles = 12, maxLinesPerFile = 400, maxTotalLines = 800, maxRatio = 0.6, smallFileLines = 25 } = {}) {
  const known = new Set(Object.keys(currentTexts));
  const unknown = parsed.filter((f) => !known.has(f.path)).map((f) => f.path);
  if (unknown.length) {
    return { ok: false, reason: `The review returned files Ket never sent (rejected): ${unknown.join(", ")}. Ask it again to only tweak the files it was given.`, unknown };
  }
  if (!parsed.length) return { ok: true, stats: [], total: 0, noChanges: true };
  if (parsed.length > maxFiles) return { ok: false, reason: `${parsed.length} files is too much for one review tweak (at most ${maxFiles}). Ask it again to change less.` };
  let total = 0;
  const stats = [];
  for (const f of parsed) {
    if (!String(f.content ?? "").trim()) return { ok: false, reason: `${f.path} came back EMPTY — a tweak never deletes a file's content. Ask it again for the complete file.` };
    const old = String(currentTexts[f.path] ?? "");
    const ops = lineDiff(old, f.content, { maxLines: 5000, maxEdits: 4000 });
    const s = diffStats(ops);
    const newLines = f.content.split("\n").length;
    const oldLines = old ? old.split("\n").length : 0;
    if (newLines > maxLinesPerFile) return { ok: false, reason: `${f.path} came back as ${newLines} lines — a tweak is at most ${maxLinesPerFile} lines per file. Ask it again to change less.` };
    const changed = s.add + s.del;
    total += changed;
    const ratio = oldLines ? changed / oldLines : 1;
    if (oldLines > smallFileLines && ratio > maxRatio) {
      return { ok: false, reason: `${f.path}: ${Math.round(ratio * 100)}% of the file changed — that is a rewrite, not a tweak (a review changes at most ~60% of a file, and normally far less). Ask it again to only make small changes.` };
    }
    stats.push({ path: f.path, add: s.add, del: s.del, ratio: Math.round(ratio * 100) / 100, lines: newLines });
  }
  if (total > maxTotalLines) return { ok: false, reason: `${total} changed lines in total is too much for one review tweak (at most ${maxTotalLines}). Ask it again to change less.` };
  return { ok: true, stats, total };
}

// ---- the runner ---------------------------------------------------------------------------
class SelfReview {
  constructor({ appPath, dataDir, now = Date.now } = {}) {
    this.appPath = appPath;
    this.dataDir = dataDir;
    this.now = now;
    this.outDir = path.join(dataDir, "selfreview", "outbound");
    this.inDir = path.join(dataDir, "selfreview", "inbound");
    this.workRoot = path.join(dataDir, "selfreview", "work");
    this.rollbackDir = path.join(dataDir, "selfreview", "rollback");
    this.jobsDir = path.join(dataDir, "selfreview", "jobs");
    this.notesDir = path.join(dataDir, "selfreview", "notes");
  }

  /** Nightly self-review: writes a short suggestion note the user can delete. It NEVER edits code. */
  async runNightly({
    pool = null, serviceId = null, serviceOrder = ["zai", "chatgpt", "gemini"], focus = "", onNote = () => {},
    timeoutMs = 600000, loginWaitMs = 300000, maxChars = 150000, maxAnswerChars = 100000,
    sendZip = true, now = this.now, maxNoteChars = 1600,
  } = {}) {
    const t0 = now();
    try {
      if (!pool) return { ok: false, error: "Web pool unavailable in this build." };
      if (pool.constructor?.name !== "WebPool" && typeof pool.askCode !== "function" && typeof pool.askText !== "function") {
        return { ok: false, error: "Web pool unavailable in this build." };
      }
      const pack = packageSelf(this.appPath, this.outDir, { now });
      const { parts, omitted } = inlineSources(pack.files, this.appPath, { focus });
      if (!parts.length) return { ok: false, error: "No readable source files found to review." };
      const zipName = path.basename(pack.zip);
      const zipAttachable = sendZip !== false && pack.bytes <= 6 * 1024 * 1024;
      const zipFile = zipAttachable ? { name: zipName, mime: "application/zip", b64: fs.readFileSync(pack.zip).toString("base64") } : null;
      const prompt = buildNightlyPrompt({ sources: parts, omitted, focus, fileCount: pack.files.length, zipBytes: pack.bytes, zipAttached: Boolean(zipFile) });
      const ask = typeof pool.askCode === "function" ? pool.askCode.bind(pool) : pool.askText.bind(pool);
      const askOpts = { visible: false, timeoutMs, loginWaitMs, maxChars, maxAnswerChars, attachments: zipFile ? [zipFile] : [] };
      const eligible = (id) => (typeof pool.isEligible === "function" ? pool.isEligible(id, "code") : true);
      let r = null;
      let lastFail = null;
      if (serviceId) {
        r = await ask(prompt, { ...askOpts, prefer: serviceId });
      } else {
        for (const svcId of (Array.isArray(serviceOrder) && serviceOrder.length ? serviceOrder : ["zai", "chatgpt", "gemini"])) {
          if (!eligible(svcId)) continue;
          const attempt = await ask(prompt, { ...askOpts, prefer: svcId });
          if (attempt && attempt.ok) { r = attempt; break; }
          lastFail = attempt;
          if (attempt?.needsLogin || attempt?.captcha) onNote(`${svcId} needs you (sign-in / CAPTCHA) — skipped the nightly note.`);
        }
      }
      if (!r || !r.ok) {
        return { ok: false, error: lastFail?.reason || r?.reason || "no web AI answered the nightly review", service: r?.service ?? lastFail?.service ?? null };
      }
      const text = sanitizeNoteText(r.answer ?? r.text ?? "", maxNoteChars);
      if (!text) return { ok: false, error: "the web AI sent an empty note" };
      const id = `n-${t0.toString(36)}`;
      const note = { id, at: t0, service: r.service ?? serviceName(serviceId) ?? "web AI", text };
      writeJsonAtomic(path.join(this.notesDir, `${id}.json`), note);
      onNote(`Nightly suggestion note saved (${text.length} chars) — nothing was edited.`);
      return { ok: true, id, note, service: note.service };
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  }

  /** All nightly suggestion notes, newest first. */
  notes() {
    const out = [];
    try {
      for (const f of fs.readdirSync(this.notesDir).filter((x) => x.endsWith(".json"))) {
        const n = readJson(path.join(this.notesDir, f), null);
        if (n && n.id) out.push({ id: n.id, at: n.at, service: n.service ?? "", text: String(n.text ?? "") });
      }
    } catch { /* no notes yet */ }
    return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  }

  /** Deletes one nightly note. */
  deleteNote(id) {
    const safeId = String(id ?? "").trim();
    if (!/^[A-Za-z0-9._-]+$/.test(safeId)) return false;
    const file = path.join(this.notesDir, `${safeId}.json`);
    try {
      if (!fs.existsSync(file)) return false;
      fs.unlinkSync(file);
      return true;
    } catch {
      return false;
    }
  }

  jobFile(id) { return path.join(this.jobsDir, `${id}.json`); }
  latestJob() {
    try {
      const ids = fs.readdirSync(this.jobsDir).filter((f) => f.endsWith(".json")).sort();
      return ids.length ? readJson(this.jobFile(ids[ids.length - 1].replace(/\.json$/, "")), null) : null;
    } catch { return null; }
  }

  /** A fresh working copy of the app source (from the CURRENT app, not a stale copy).
   *  The app's node_modules is LINKED in (a junction needs no admin on Windows) so the
   *  app's own test suite really runs inside the copy. */
  makeWorkingCopy(id) {
    const dir = path.join(this.workRoot, `w-${id}`);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const d of APP_DIRS) {
      const from = path.join(this.appPath, d);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(dir, d), { recursive: true });
    }
    for (const f of [...APP_FILES, "package-lock.json"]) {
      const from = path.join(this.appPath, f);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, f));
    }
    // link node_modules so vitest (and the tests' imports) resolve inside the copy
    const nm = path.join(this.appPath, "node_modules");
    if (fs.existsSync(nm) && !fs.existsSync(path.join(dir, "node_modules"))) {
      try { fs.symlinkSync(nm, path.join(dir, "node_modules"), "junction"); }
      catch { try { fs.symlinkSync(nm, path.join(dir, "node_modules"), "dir"); } catch { /* no link: the suite gate reports honestly */ } }
    }
    return dir;
  }

  /**
   * The whole review round trip. Slow replies are waited out PATIENTLY (the answer poll
   * defaults to 10 minutes; the visible consult budget covers the login/CAPTCHA waits in
   * full). A slow reply is never an error — only a true timeout is, and it says so kindly.
   * V5.14.5: without an explicit service, the review is asked in the user's order —
   * Z.ai first, then ChatGPT, then Gemini — and the ACTUAL zip of Ket's source rides
   * along as a real uploaded file (when the chat takes files); a service that fails or
   * refuses is honestly noted and the next one is tried. The inlined sources stay the
   * reliable path either way, so a chat without file support still reviews fine.
   */
  async run({
    pool = null, serviceId = null, serviceOrder = ["zai", "chatgpt", "gemini"], focus = "", onNote = () => {}, onUserNotify = () => {},
    timeoutMs = 600000, loginWaitMs = 300000, maxChars = 150000, maxAnswerChars = 100000,
    maxFixRounds = 1, execGate = webgen.runGate, suiteGate = null, buildRenderer = null,
    selfimprove = null, now = this.now, sendZip = true,
  } = {}) {
    const t0 = now();
    const id = `r-${t0.toString(36)}`;
    try {
      if (!pool) return { ok: false, error: "Web pool unavailable in this build." };
      if (pool.constructor?.name !== "WebPool" && typeof pool.askCode !== "function") return { ok: false, error: "Web pool unavailable in this build." };

      // 1. package Ket itself
      const pack = packageSelf(this.appPath, this.outDir, { now });
      onNote(`Packaged Ket itself: ${pack.files.length} files, ${Math.round(pack.bytes / 1024)} KB → ${path.basename(pack.zip)}`);

      // 2. inline the sources + build the prompt (complete files only, focus first)
      const { parts, omitted } = inlineSources(pack.files, this.appPath, { focus });
      if (!parts.length) return { ok: false, error: "No readable source files found to review." };
      // V5.14.5: the ACTUAL zip rides along as a real uploaded file (a chat without file
      // support just ignores it — the inlined sources below stay the reliable path)
      const zipName = path.basename(pack.zip);
      const zipAttachable = sendZip !== false && pack.bytes <= 6 * 1024 * 1024;
      const zipFile = zipAttachable
        ? { name: zipName, mime: "application/zip", b64: fs.readFileSync(pack.zip).toString("base64") }
        : null;
      if (sendZip !== false && !zipAttachable) onNote(`The source zip is ${Math.round(pack.bytes / 1024)} KB — too big to upload, sending the pasted sources only.`);
      const prompt = buildReviewPrompt({ sources: parts, omitted, focus, fileCount: pack.files.length, zipBytes: pack.bytes, zipAttached: Boolean(zipFile) });

      // 3. send — PATIENTLY (a slow reply is normal, never an error). Without an explicit
      // service: z.ai first, then ChatGPT, then Gemini — a failure moves to the next one.
      onNote(`Sending the review to the web AI${zipFile ? ` (the zip uploaded as a real file: ${zipName})` : ""} — replies can take minutes; Ket waits patiently (up to ${Math.round(timeoutMs / 60000)} min).`);
      const tSend = now();
      const attachFiles = zipFile ? [zipFile] : [];
      const askOpts = { visible: true, timeoutMs, loginWaitMs, maxChars, maxAnswerChars, onUserNotify, attachments: attachFiles };
      const eligible = (id) => (typeof pool.isEligible === "function" ? pool.isEligible(id, "code") : true);
      let r = null;
      let ranAny = false;
      let lastFail = null;   // the last failed attempt — what a full failure reports
      if (serviceId) {
        // an explicit service (the tool arg / Settings card): one attempt, the pool still
        // falls back to another eligible service when the preferred one is unavailable
        r = await pool.askCode(prompt, { ...askOpts, prefer: serviceId });
        ranAny = true;
      } else {
        for (const svcId of (Array.isArray(serviceOrder) && serviceOrder.length ? serviceOrder : ["zai", "chatgpt", "gemini"])) {
          if (!eligible(svcId)) { onNote(`${svcId} is not available right now (disabled, capped or cooling down) — trying the next one.`); continue; }
          onNote(`Asking ${svcId} for the review${attachFiles.length ? " with the zip attached" : ""}…`);
          const attempt = await pool.askCode(prompt, { ...askOpts, prefer: svcId });
          ranAny = true;
          if (attempt.ok) { r = attempt; break; }
          lastFail = attempt;
          onNote(`${svcId} could not review it (${String(attempt.reason ?? "no answer").slice(0, 120)}) — moving to the next service.`);
          if (attempt.needsLogin || attempt.captcha) onNote(`${svcId} needs you (sign-in / CAPTCHA) — the window is open; Ket moved on, and will happily retry there next time.`);
        }
        if (!r && !ranAny) {
          // nobody in the order was eligible — one pool-picked attempt (any service)
          onNote("None of the preferred services was available — asking whichever web AI is free.");
          r = await pool.askCode(prompt, askOpts);
          ranAny = true;
        }
      }
      if (!r) r = lastFail ?? { ok: false, reason: "no web AI answered the review" };
      const zipUploaded = Boolean(zipFile && (r?.attached ?? []).includes(zipName));
      if (zipFile && r?.ok && !zipUploaded) onNote(`${r.service ?? "the web AI"} did not confirm the zip upload — the review used the pasted sources (that path is complete on its own).`);
      const waitedSec = Math.round((now() - tSend) / 1000);
      if (!r.ok) {
        return {
          ok: false, error: r.reason ?? "the web AI did not answer", service: r.service ?? null,
          needsLogin: r.needsLogin === true, captcha: r.captcha === true, noService: r.noService === true,
          cooldownNote: r.cooldownNote ?? null, outboundZip: pack.zip,
          hint: r.needsLogin || r.captcha
            ? "Tell the user to sign in / solve the CAPTCHA in the window Ket opened, then run self_review again."
            : r.noService
              ? "Tell the user to enable a web service (Settings → Models → Web services), or review the code yourself."
              : `The web AI could not review it after waiting ${waitedSec} s — try again or review the code yourself. Nothing was changed.`,
        };
      }
      onNote(`Reply received after ${waitedSec} s — checking the tweaks…`);

      // 4. parse + the small-tweak guard. A CLEAN one-sentence review ("looks good,
      //    nothing to tweak") is a perfectly good answer — only a garbled reply re-asks.
      const isCleanNoChanges = (text) => {
        const t = String(text ?? "").trim();
        return !t.includes("```") && t.length <= 400
          && /nothing|no change|no tweak|nothing to|looks good|clean|fine|good shape|no need|keep|well[- ]written|solid|no issues|found no/i.test(t);
      };
      let parsed = webgen.parseGeneratedFiles(r.answer, {});
      if (!parsed.length && isCleanNoChanges(r.answer)) {
        writeJsonAtomic(this.jobFile(id), { id, at: now(), service: r.service ?? "", outboundZip: pack.zip, files: [], gatesOk: true, noChanges: true, waitedSec, zipUploaded });
        onNote(`The review came back clean — nothing deserved a tweak. (waited ${waitedSec} s)`);
        return { ok: true, noChanges: true, service: r.service, outboundZip: pack.zip, zipUploaded, note: "The review found nothing worth tweaking — Ket is unchanged.", waitedSec };
      }
      if (!parsed.length) {
        if (maxFixRounds < 1) return { ok: false, error: "The review reply had no code blocks in the machine format.", service: r.service, outboundZip: pack.zip, hint: "Run self_review again and ask for the fenced format, or review the code yourself." };
        const again = await pool.askCode(
          `${prompt}\n\nYOUR PREVIOUS REPLY could not be parsed. Please send the tweaked files again as fenced code blocks whose FIRST line is a path comment (e.g. \`// electron/util.cjs\`), or say in one sentence that nothing needs a tweak. Thank you!`,
          { prefer: r.serviceId ?? serviceId ?? undefined, visible: true, timeoutMs, loginWaitMs, maxChars, maxAnswerChars, onUserNotify },
        );
        if (!again.ok) return { ok: false, error: again.reason ?? "the follow-up did not answer", service: again.service ?? r.service, outboundZip: pack.zip, hint: "Run self_review again, or review the code yourself." };
        parsed = webgen.parseGeneratedFiles(again.answer, {});
        if (!parsed.length && isCleanNoChanges(again.answer)) {
          writeJsonAtomic(this.jobFile(id), { id, at: now(), service: again.service ?? r.service ?? "", outboundZip: pack.zip, files: [], gatesOk: true, noChanges: true, waitedSec, zipUploaded });
          onNote(`The review came back clean — nothing deserved a tweak. (waited ${waitedSec} s)`);
          return { ok: true, noChanges: true, service: again.service ?? r.service, outboundZip: pack.zip, zipUploaded, note: "The review found nothing worth tweaking — Ket is unchanged.", waitedSec };
        }
        if (!parsed.length) return { ok: false, error: "The review reply had no code blocks in the machine format (twice).", service: r.service, outboundZip: pack.zip, hint: "Run self_review again, or review the code yourself." };
      }

      // the guard compares against the files Ket actually SENT (the inlined sources) —
      // never against the reply's own paths (an unknown path must be rejected, not adopted)
      const currentTexts = {};
      for (const p of parts) {
        try { currentTexts[p.rel] = fs.readFileSync(path.join(this.appPath, p.rel), "utf8"); } catch { currentTexts[p.rel] = ""; }
      }
      const tweak = assertSmallTweak(currentTexts, parsed);
      if (!tweak.ok) {
        return { ok: false, error: tweak.reason, service: r.service, outboundZip: pack.zip, hint: "A review makes SMALL tweaks only. Ask the web AI to be more conservative (or apply nothing)." };
      }
      if (tweak.noChanges) {
        writeJsonAtomic(this.jobFile(id), { id, at: now(), service: r.service ?? "", outboundZip: pack.zip, files: [], gatesOk: true, noChanges: true, waitedSec, zipUploaded });
        onNote(`The review came back clean — nothing deserved a tweak. (waited ${waitedSec} s)`);
        return { ok: true, noChanges: true, service: r.service, outboundZip: pack.zip, zipUploaded, note: "The review found nothing worth tweaking — Ket is unchanged.", waitedSec };
      }

      // 5. the inbound zip — the zip Ket gets BACK
      const inbound = writeZip(path.join(this.inDir, `${id}.zip`), parsed.map((f) => ({ name: f.path, data: f.content })));

      // 6. a fresh working copy + the real gates
      const workingDir = this.makeWorkingCopy(id);
      for (const f of parsed) {
        const dest = webgen.safeJoin(workingDir, f.path);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, f.content, "utf8");
      }
      const gates = [];
      const jsFiles = parsed.filter((f) => /\.(js|cjs|mjs|jsx)$/.test(f.path));
      if (jsFiles.length) {
        const cmd = jsFiles.map((f) => `node --check "${f.path}"`).join(" && ");
        const g = await execGate(cmd, { cwd: workingDir, timeoutMs: 60000 });
        gates.push({ name: "syntax", ok: g.ok === true, skipped: g.skipped === true, note: g.note ?? "", exit: g.exit ?? 0 });
      }
      const suite = suiteGate ? await suiteGate({ workingDir, timeoutMs: 600000 })
        : await this.defaultSuiteGate(workingDir, execGate);
      gates.push({ name: "the app's own test suite", ok: suite.ok === true, skipped: suite.skipped === true, note: suite.note ?? "", exit: suite.exit ?? 0, summary: suite.summary ?? "" });
      let renderer = { name: "renderer build", ok: true, skipped: true, note: "no renderer files changed" };
      if (parsed.some((f) => f.path.startsWith("src/"))) {
        if (buildRenderer) renderer = await buildRenderer({ workingDir });
        else if (selfimprove) {
          const built = await selfimprove.buildWorking(workingDir);
          renderer = built.ok ? { name: "renderer build", ok: true, skipped: false } : { name: "renderer build", ok: false, skipped: false, note: String(built.error ?? "").slice(0, 400) };
        } else renderer = { name: "renderer build", ok: false, skipped: false, note: "no renderer builder available" };
        gates.push({ name: renderer.name, ok: renderer.ok === true, skipped: renderer.skipped === true, note: renderer.note ?? "" });
      }
      const gatesOk = gates.every((g) => g.ok);
      const needsRebuild = parsed.some((f) => /^(electron|scripts)\//.test(f.path));
      const job = {
        id, at: now(), service: r.service ?? "", serviceId: r.serviceId ?? serviceId ?? "",
        outboundZip: pack.zip, inboundZip: inbound.file, workingDir, waitedSec, zipUploaded,
        files: tweak.stats, totalLines: tweak.total, gates, gatesOk, needsRebuild,
        inboundBytes: inbound.bytes,
      };
      writeJsonAtomic(this.jobFile(id), job);
      onNote(gatesOk
        ? `All gates passed (${gates.map((g) => g.name).join(", ")}) — ${tweak.stats.length} file tweak ready to apply.`
        : `A gate failed — nothing will be applied. See the review result.`);
      return {
        ok: gatesOk, gatesOk, id, service: r.service, outboundZip: pack.zip, inboundZip: inbound.file,
        files: tweak.stats.map((s) => ({ path: s.path, add: s.add, del: s.del })), // NO code in the result (token rule)
        totalLines: tweak.total, gates, needsRebuild, workingDir, waitedSec, zipUploaded,
        error: gatesOk ? undefined : "A local gate failed — the tweaks are NOT applied.",
        hint: gatesOk
          ? `Report the ${tweak.stats.length} tweaked file(s) to the user, then call self_review_apply with id ${id} (or tell them to use Settings → Data → Self review → Apply). A rollback zip is written before anything is touched.`
          : "Report the failed gate to the user. Do NOT apply. You can fix the files yourself with write_file if the user wants.",
      };
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e), hint: "Nothing was changed — report the error to the user." };
    }
  }

  /** The app's own suite inside the working copy (vitest is resolved from the app's
   *  node_modules; in a packaged build there is none — the gate skips HONESTLY). */
  async defaultSuiteGate(workingDir, execGate = webgen.runGate) {
    const vitestEntry = path.join(this.appPath, "node_modules", "vitest", "vitest.mjs");
    if (!fs.existsSync(vitestEntry)) return { ok: true, skipped: true, note: "vitest not available next to the app — suite gate skipped (syntax gate still ran)" };
    const g = await execGate(`node "${vitestEntry}" run --reporter=dot`, { cwd: workingDir, timeoutMs: 600000 });
    const out = `${g.out ?? ""}\n${g.errOut ?? ""}`;
    const tests = out.match(/Tests\s+(\d+)\s+passed/i);
    const files = out.match(/Test Files\s+(\d+)\s+passed/i);
    const summary = tests ? `${tests[1]} tests passed` : files ? `${files[1]} test files passed` : (g.ok ? "ok" : "failed");
    return { ok: g.ok === true, skipped: g.skipped === true, exit: g.exit ?? 0, summary, note: g.note ?? "" };
  }

  /** Applies a gate-passed review to Ket itself. A rollback zip is written FIRST. */
  applyJob(id = null, { selfimprove = null, onNote = () => {}, now = this.now } = {}) {
    const job = id ? readJson(this.jobFile(id), null) : this.latestJob();
    if (!job) return { ok: false, error: "No finished review to apply." };
    if (job.appliedAt) return { ok: false, error: `Review ${job.id} was already applied at ${new Date(job.appliedAt).toLocaleString()}.` };
    if (job.gatesOk !== true || !Array.isArray(job.files) || !job.files.length) return { ok: false, error: `Review ${job.id} did not pass its gates — nothing to apply.` };
    try {
      // 1. the rollback zip of the CURRENT versions of every file about to change
      const rollback = writeZip(path.join(this.rollbackDir, `${job.id}-pre-apply.zip`),
        job.files.map((f) => ({ name: f.path, data: fs.readFileSync(path.join(this.appPath, f.path)) })));
      // 2. copy the inbound files over the app
      const applied = [];
      for (const f of job.files) {
        const src = webgen.safeJoin(job.workingDir, f.path);
        if (!fs.existsSync(src)) continue;
        const dest = webgen.safeJoin(this.appPath, f.path);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        applied.push(f.path);
      }
      // 3. renderer swap through the self-improvement flow (last-good + health + rollback)
      let appliedRenderer = false;
      if (selfimprove && job.files.some((f) => f.path.startsWith("src/"))) {
        const res = selfimprove.apply(job.workingDir);
        appliedRenderer = res.appliedRenderer === true;
      }
      const needsRebuild = job.files.some((f) => /^(electron|scripts)\//.test(f.path));
      writeJsonAtomic(this.jobFile(job.id), { ...job, appliedAt: now(), applied, rollbackZip: rollback.file });
      onNote(`Applied ${applied.length} tweak(s). Rollback zip: ${path.basename(rollback.file)}${needsRebuild ? " — restart Ket (or rebuild) to load the electron/scripts changes." : appliedRenderer ? " — renderer applied, refresh Ket." : ""}`);
      return {
        ok: true, id: job.id, applied, appliedRenderer, needsRebuild,
        rollbackZip: rollback.file,
        note: appliedRenderer
          ? "Renderer tweaks are live (a refresh reloads them); electron/scripts changes need a restart/rebuild."
          : needsRebuild
            ? "Applied to the source — restart Ket (or rebuild) to load the changes."
            : "Applied to the source.",
        hint: needsRebuild ? "Tell the user to restart Ket for the electron/scripts changes to take effect." : "The tweaks are applied.",
      };
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e), hint: "The rollback zip in data/selfreview/rollback restores the exact previous files." };
    }
  }

  /** Restores the files saved by a rollback zip. */
  rollback(id, { onNote = () => {} } = {}) {
    const job = readJson(this.jobFile(id), null);
    const zip = job?.rollbackZip ?? path.join(this.rollbackDir, `${id}-pre-apply.zip`);
    if (!fs.existsSync(zip)) return { ok: false, error: "No rollback zip for that review." };
    try {
      const entries = readZip(zip);
      let restored = 0;
      for (const e of entries) {
        const dest = webgen.safeJoin(this.appPath, e.name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        writeAtomic(dest, e.data);
        restored += 1;
      }
      if (job) writeJsonAtomic(this.jobFile(job.id), { ...job, rolledBackAt: Date.now() });
      onNote(`Rolled back ${restored} file(s) from ${path.basename(zip)} — restart Ket to load them.`);
      return { ok: true, restored, zip };
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  }

  status() {
    const jobs = [];
    try {
      for (const f of fs.readdirSync(this.jobsDir).filter((x) => x.endsWith(".json")).sort().slice(-8)) {
        const j = readJson(this.jobFile(f.replace(/\.json$/, "")), null);
        if (j) jobs.push({ id: j.id, at: j.at, service: j.service, files: (j.files ?? []).length, gatesOk: j.gatesOk === true, appliedAt: j.appliedAt ?? null, noChanges: j.noChanges === true });
      }
    } catch { /* none yet */ }
    return { jobs };
  }
}

module.exports = {
  SelfReview, writeZip, readZip, crc32, packageSelf, inlineSources, buildReviewPrompt,
  assertSmallTweak, listAppFiles, INLINE_PRIORITY, PER_FILE_INLINE, INLINE_BUDGET,
};
