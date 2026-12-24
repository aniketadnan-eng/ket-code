// KetCode V5 — built-in tools. "A reply may only claim an action if a tool result exists."
// Every tool returns a plain JSON-serialisable result that the UI can render as a
// confirmation card. Approval classes:
//   read      — never asks (plan mode allows these)
//   write     — asks in "ask" mode, auto in "auto", refused in "plan"
//   dangerous — always asks (power actions, cleaning, running commands), even in auto
const fs = require("node:fs");
const path = require("node:path");
const { exec } = require("node:child_process");
const { truncate, capToolOutput, readJson, writeJsonAtomic, fmtWhen } = require("./util.cjs");
const { formatCommandResult } = require("./command-result.cjs");
const power = require("./power.cjs");
const webgen = require("./webgen.cjs");
const { craftConsultPrompt } = require("./webprompt.cjs");
const { isDestructiveCommand: isDestructiveCmdPerm, checkToolPermission } = require("./permissions.cjs");

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "release", "build", "__pycache__", ".venv", "venv", ".next", "out"]);
// PATCH 34 - kill switch for web streaming: false restores today's behavior exactly
// (onChunk: null, no streamed flag).
const WEB_STREAM = true;
// The wiring rule: only hand the ask a real onChunk when the switch is on.
// Pure + exported for tests.
function streamOnChunk(enabled, handler) {
  return enabled && typeof handler === "function" ? handler : null;
}
const TEXT_EXT = new Set([".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx", ".json", ".md", ".txt", ".css", ".html", ".py", ".ps1", ".yml", ".yaml", ".toml", ".ini", ".cfg", ".sh", ".bat", ".cmd", ".sql", ".rs", ".go", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".xml", ".svg"]);

function resolveInProject(projectDir, p) {  // (kept name; used by several tools)
  if (!p) throw new Error("path is required");
  const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(projectDir ?? process.cwd(), p);
  return abs;
}
function assertSafe(abs, { forWrite = false, projectDir } = {}) {
  const home = path.dirname(projectDir ?? "");
  // never touch the app's own data dir or Windows/system areas on write
  if (forWrite) {
    const bad = [process.env.WINDIR ?? "C:\\Windows", process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Temp") : null];
    const a = String(abs).toLowerCase();
    for (const b of bad) {
      if (!b) continue;
      const bl = String(b).toLowerCase().replace(/[\\/]+$/, "");
      if (bl && (a === bl || a.startsWith(bl + "\\") || a.startsWith(bl + "/"))) throw new Error(`Refusing to write under ${b}`);
    }
  }
  return abs;
}

const READ_DEFAULT_CHAR_CAP = 12000;
const READ_MAX_LINE_CHARS = 2000;

/** OpenCode-style read slice: numbered lines ("12: code"), start_line/end_line (or offset/limit),
 *  whole-line cap at 12k chars, and a footer OUTSIDE the cap that names the exact range and next start_line. */
function formatReadSlice(rawText, opts = {}) {
  const normalized = String(rawText ?? "").replace(/\r\n?/g, "\n");
  const allLines = normalized.length === 0 ? [] : normalized.split("\n");
  if (allLines.length && allLines[allLines.length - 1] === "") allLines.pop();
  const totalLines = allLines.length;
  const firstNum = (...vals) => {
    for (const v of vals) {
      if (v === undefined || v === null || v === "") continue;
      const n = Math.floor(Number(v));
      if (Number.isFinite(n)) return n;
    }
    return null;
  };
  const startLine = Math.max(1, firstNum(opts.start_line, opts.startLine, opts.offset) ?? 1);
  let requestedEnd = totalLines;
  const endN = firstNum(opts.end_line, opts.endLine);
  const limN = firstNum(opts.limit);
  if (endN !== null) requestedEnd = Math.max(startLine, endN);
  else if (limN !== null) requestedEnd = startLine + Math.max(1, limN) - 1;
  const maxEnd = Math.min(totalLines, requestedEnd);
  const charCap = Math.max(1000, Number(opts.maxChars) || READ_DEFAULT_CHAR_CAP);
  const charOffset = Math.max(0, Math.floor(Number(opts.char_offset ?? opts.charOffset ?? opts.start_char ?? opts.startChar ?? opts.offset_chars ?? 0) || 0));

  if (totalLines === 0) {
    return { text: "[Empty file — 0 lines]", startLine: 0, endLine: 0, totalLines: 0, truncated: false, truncatedByCap: false, nextStartLine: null };
  }
  if (startLine > totalLines) {
    return { text: `[Range out of bounds: requested start_line=${startLine}, but file only has ${totalLines} total lines.]`, startLine, endLine: totalLines, totalLines, truncated: false, truncatedByCap: false, nextStartLine: null };
  }

  const outLines = [];
  let chars = 0;
  let actualEnd = startLine - 1;
  let truncatedByCap = false;
  let lineCut = false;
  let nextCharOffset = null;
  for (let ln = startLine; ln <= maxEnd; ln += 1) {
    let line = allLines[ln - 1];
    // Allow continuing into a long line via char_offset.
    if (ln === startLine && charOffset > 0) line = line.slice(charOffset);
    if (line.length > READ_MAX_LINE_CHARS) {
      lineCut = true;
      const kept = line.slice(0, READ_MAX_LINE_CHARS);
      nextCharOffset = (ln === startLine ? charOffset : 0) + READ_MAX_LINE_CHARS;
      line = `${kept} ... [line truncated at ${READ_MAX_LINE_CHARS} chars]`;
    }
    const formatted = `${ln}: ${line}`;
    if (outLines.length > 0 && chars + formatted.length + 1 > charCap) { truncatedByCap = true; break; }
    outLines.push(formatted);
    chars += formatted.length + 1;
    actualEnd = ln;
    // If a line was cut mid-line, stop here so the caller can continue that line.
    if (lineCut) break;
  }

  const hasMoreAfter = actualEnd < totalLines;
  const hasBefore = startLine > 1;
  const truncated = truncatedByCap || hasMoreAfter || hasBefore || lineCut;
  const nextStartLine = hasMoreAfter ? actualEnd + 1 : (lineCut ? actualEnd : null);

  let footer;
  if (hasMoreAfter) {
    const reason = truncatedByCap ? `output capped at ${charCap} chars` : `requested range ended at line ${actualEnd}`;
    footer = `\n[TRUNCATED (${reason}): showing lines ${startLine}-${actualEnd} of ${totalLines} total. Do NOT guess or make claims about unread lines. Call read_file with start_line=${nextStartLine} (or use search_files) to inspect the rest.]`;
  } else if (lineCut) {
    footer = `
[TRUNCATED (a line was cut at ${READ_MAX_LINE_CHARS} chars): showing lines ${startLine}-${actualEnd} of ${totalLines} total${hasBefore ? ` (lines 1-${startLine - 1} not shown)` : ""}. Continue this line with start_line=${actualEnd}&char_offset=${nextCharOffset}, or use search_files for that line.]`;
  } else if (hasBefore) {
    footer = `\n[END OF FILE: showing lines ${startLine}-${actualEnd} of ${totalLines} total (lines 1-${startLine - 1} not shown). Call read_file with start_line/end_line or use search_files before making claims about unread parts of this file.]`;
  } else {
    footer = `\n[COMPLETE FILE: showing all ${totalLines} lines (1-${totalLines}).]`;
  }

  return { text: outLines.join("\n") + footer, startLine, endLine: actualEnd, totalLines, truncated, truncatedByCap, nextStartLine, next_char_offset: nextCharOffset };
}

function readFileTool(args, ctx) {
  const a = args && typeof args === "object" ? args : {};
  const abs = resolveInProject(ctx.projectDir, a.path ?? a.file_path);
  const st = fs.statSync(abs);
  if (st.size > 2_000_000) return { ok: false, error: `File too large (${Math.round(st.size / 1e6)} MB). Read it in pieces with run_command.` };
  const text = fs.readFileSync(abs, "utf8");
  const sl = formatReadSlice(text, a);
  if (sl.totalLines > 0 && sl.startLine > sl.totalLines) {
    return { ok: false, error: `start_line ${sl.startLine} is past the end of ${path.basename(abs)} (${sl.totalLines} lines total).` };
  }
  return {
    ok: true, path: abs, lines: sl.totalLines, total_lines: sl.totalLines,
    start_line: sl.startLine, end_line: sl.endLine, truncated: sl.truncated,
    next_start_line: sl.nextStartLine, next_char_offset: sl.next_char_offset, mtimeMs: st.mtimeMs, size: st.size, text: sl.text,
  };
}

class Memory {
  constructor(dir, { projectDir = "" } = {}) {
    this.dir = dir;
    this.file = path.join(dir, "memory.json");
    this.projectDir = projectDir;
    this.data = readJson(this.file, {});
    if (!this.data || typeof this.data !== "object" || Array.isArray(this.data)) this.data = {};
  }
  _memoryModule() { return require("./engine/memory.cjs"); }
  _projectFile(projectDir) {
    const dir = projectDir || this.projectDir;
    return dir ? path.join(String(dir), ".ketcode", "memory", "records.json") : null;
  }
  _valueOf(v) {
    if (v == null) return "";
    if (typeof v === "string") return v;
    return String(v.value ?? v.text ?? "");
  }
  write(key, value, opts = {}) {
    const meta = opts && typeof opts === "object" ? opts : {};
    const k = String(key).slice(0, 80);
    const mem = this._memoryModule();
    const projectDir = meta.projectDir || this.projectDir || "";
    let scope = meta.scope === "project" || meta.scope === "global" ? meta.scope : "";
    const kind = ["fact", "preference", "project"].includes(meta.kind) ? meta.kind : undefined;
    if (!scope) scope = kind === "project" && projectDir ? "project" : "global";
    const file = scope === "project" ? this._projectFile(projectDir) : this.file;
    if (scope === "project" && !file) return { ok: false, error: "projectDir is required for project memory" };
    const map = scope === "project" ? mem.readRecordMap(file) : this.data;
    const prev = map[k] && typeof map[k] === "object" ? map[k] : null;
    const rec = mem.normalizeRecord(k, {
      ...(prev || {}),
      value: String(value).slice(0, 8000),
      text: String(value).slice(0, 8000),
      ts: Date.now(),
      scope,
      ...(kind ? { kind } : {}),
      ...(Array.isArray(meta.tags) ? { tags: meta.tags } : {}),
    }, scope);
    map[k] = rec;
    if (scope === "project") mem.writeRecordMap(file, map);
    else {
      this.data[k] = rec;
      writeJsonAtomic(this.file, this.data);
    }
    return { ok: true, key: k, scope, kind: rec.kind, id: rec.id };
  }
  read(key, opts = {}) {
    if (key) {
      if (this.data[String(key)] !== undefined) return this._valueOf(this.data[String(key)]);
      const pf = this._projectFile(opts?.projectDir);
      if (pf) {
        const rec = this._memoryModule().readRecordMap(pf)[String(key)];
        if (rec) return this._valueOf(rec);
      }
      return "";
    }
    const lines = Object.entries(this.data).map(([k, v]) => `${k}: ${this._valueOf(v)}`);
    const pf = this._projectFile(opts?.projectDir);
    if (pf) {
      const pmap = this._memoryModule().readRecordMap(pf);
      for (const [k, rec] of Object.entries(pmap)) {
        if (this.data[k] === undefined) lines.push(`${k}: ${this._valueOf(rec)}`);
      }
    }
    return lines.join("\n");
  }
  /** Relevance-ranked recall across global + project records. Returns "" when empty. */
  recall({ query = "", projectDir = "", limit = 8, maxChars = 1800 } = {}) {
    const mem = this._memoryModule();
    const records = [];
    const seen = new Set();
    for (const [k, v] of Object.entries(this.data)) {
      const rec = mem.normalizeRecord(k, v, "global");
      if (!rec.key && !rec.value) continue;
      seen.add(`${rec.key.toLowerCase()}|${rec.value.toLowerCase()}`);
      records.push(rec);
    }
    const pf = this._projectFile(projectDir);
    if (pf) {
      for (const rec of Object.values(mem.readRecordMap(pf))) {
        const sig = `${rec.key.toLowerCase()}|${rec.value.toLowerCase()}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        records.push({ ...rec, scope: "project" });
      }
    }
    if (!records.length) return "";
    const ranked = mem.rankMemoryRecords(records, query, { limit, maxChars });
    for (const rec of ranked.picked) {
      const map = rec.scope === "project" ? null : this.data;
      if (map && map[rec.key] && typeof map[rec.key] === "object") {
        map[rec.key].hits = (Number(map[rec.key].hits) || 0) + 1;
      }
    }
    return ranked.block;
  }
  forget({ key = "", match = "", id = "", projectDir = "" } = {}) {
    const mem = this._memoryModule();
    const removed = [];
    const wantKey = String(key ?? "").trim();
    const wantId = String(id ?? "").trim();
    const needle = String(match ?? "").trim().toLowerCase();
    if (!wantKey && !wantId && !needle) return { ok: false, error: "Provide key, id, or match" };
    for (const [k, v] of Object.entries(this.data)) {
      const rec = mem.normalizeRecord(k, v, "global");
      const hit = (wantKey && k.toLowerCase() === wantKey.toLowerCase()) ||
        (wantId && (rec.id === wantId || k.toLowerCase() === wantId.toLowerCase())) ||
        (needle && (k.toLowerCase().includes(needle) || rec.value.toLowerCase().includes(needle)));
      if (!hit) continue;
      delete this.data[k];
      removed.push({ key: k, scope: "global", kind: rec.kind });
    }
    if (removed.length) writeJsonAtomic(this.file, this.data);
    const pf = this._projectFile(projectDir);
    if (pf) {
      const res = mem.forgetMemory({ projectDir: projectDir || this.projectDir, key: wantKey, match: needle, id: wantId });
      for (const r of res.removed || []) removed.push(r);
    }
    return { ok: true, removed, count: removed.length, ...(removed.length ? {} : { note: "No matching memory found" }) };
  }
  keys() { return Object.keys(this.data); }
  delete(key) {
    const k = String(key);
    delete this.data[k];
    writeJsonAtomic(this.file, this.data);
    const pf = this._projectFile(this.projectDir);
    if (pf) {
      const map = this._memoryModule().readRecordMap(pf);
      if (map[k]) { delete map[k]; this._memoryModule().writeRecordMap(pf, map); }
    }
  }
}

/** Escapes like PowerShell regex-free where used; walks a tree with hard caps. */
function walk(root, { maxFiles = 4000, maxDepth = 12 } = {}) {
  const out = [];
  const step = (dir, depth) => {
    if (out.length >= maxFiles || depth > maxDepth) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!IGNORED_DIRS.has(e.name) && !e.name.startsWith(".")) step(full, depth + 1); continue; }
      if (e.isSymbolicLink()) continue;
      out.push(full);
    }
  };
  step(root, 0);
  return out;
}

// ---- tool definitions ---------------------------------------------------------
// V5.14.21 PATCH 7: helper to detect if the user explicitly named a service in their message.
// Only matches "/\bask\s+(<known ids>)\b/i". If exactly ONE distinct service is found, return it;
// otherwise (none or 2+ distinct) return null. This overrides the model's choice in web_consult.
function detectNamedService(text, knownIds) {
  text = require("./namedask.cjs").normalizeServiceNames(text);
  if (!text || !Array.isArray(knownIds) || knownIds.length === 0) return null;
  const idPattern = knownIds.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp(`\\bask\\s+(${idPattern})\\b`, "gi");
  const matches = [...String(text).matchAll(re)];
  if (matches.length === 0) return null;
  const found = new Set(matches.map((m) => m[1].toLowerCase()));
  return found.size === 1 ? [...found][0] : null;
}

const BUILTIN_TOOLS = [
  {
    name: "open_app", approval: "write", group: "files", stage: "Opening",
    description: "Open a file, folder, website or an application on the user's PC with its default handler (browser for URLs, the default app for files, the app itself for executables). Use it when the user asks to open/run/launch/show something. For shell work that needs the command output, use run_command instead.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Absolute or project-relative file/folder path, http(s) URL, or the name/path of an app to launch" },
        args: { type: "array", items: { type: "string" }, description: "Optional command-line arguments when launching an app" },
      },
      required: ["target"],
    },
    async run({ target, args }, ctx) {
      return openTarget(target, { args, projectDir: ctx.projectDir });
    },
  },
  {
    name: "read_file", approval: "read", group: "files",
    description: "Read a text file (UTF-8). Path may be relative to the project or absolute. Output is line-numbered (\"12: code\"). A large file is returned in line ranges: call again with start_line and end_line (1-based, inclusive; offset/limit also work). If the result is cut, read the rest with start_line or use search_files before making claims about unread parts.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path" },
        start_line: { type: "number", description: "Optional first line to return (1-based). Default 1. Alias: offset." },
        end_line: { type: "number", description: "Optional last line to return (1-based, inclusive). Default the last line of the file." },
        offset: { type: "number", description: "Alias for start_line." },
        limit: { type: "number", description: "Number of lines to return from start_line (alternative to end_line)." },
      },
      required: ["path"],
    },
    async run(args, ctx) { return readFileTool(args, ctx); },
  },
  {
    name: "list_dir", approval: "read", group: "files",
    description: "List a directory's entries with sizes.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "Directory (default: project root)" } } },
    async run({ path: p }, ctx) {
      const abs = resolveInProject(ctx.projectDir, p ?? ".");
      const rows = fs.readdirSync(abs, { withFileTypes: true }).slice(0, 500).map((e) => {
        let size = null;
        try { size = e.isFile() ? fs.statSync(path.join(abs, e.name)).size : null; } catch { /* racing file */ }
        return { name: e.name, dir: e.isDirectory(), size };
      });
      return { ok: true, path: abs, entries: rows };
    },
  },
  {
    name: "search_files", approval: "read", group: "files",
    description: "Search file contents (case-insensitive substring or /regex/) in the project. Skips node_modules/.git/dist.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, path: { type: "string", description: "Subdirectory to search (default: project root)" }, regex: { type: "boolean" } }, required: ["query"] },
    async run({ query, path: p, regex }, ctx) {
      const root = resolveInProject(ctx.projectDir, p ?? ".");
      let matcher;
      if (regex) matcher = new RegExp(query, "i");
      const q = query.toLowerCase();
      const hits = [];
      for (const f of walk(root)) {
        if (!TEXT_EXT.has(path.extname(f).toLowerCase())) continue;
        let text;
        try { if (fs.statSync(f).size > 1_000_000) continue; text = fs.readFileSync(f, "utf8"); } catch { continue; }
        const lines = text.split("\n");
        for (let i = 0; i < lines.length && hits.length < 60; i += 1) {
          const hit = matcher ? matcher.test(lines[i]) : lines[i].toLowerCase().includes(q);
          if (hit) hits.push({ file: path.relative(ctx.projectDir ?? root, f), line: i + 1, text: truncate(lines[i].trim(), 160) });
        }
        if (hits.length >= 60) break;
      }
      return { ok: true, hits, truncated: hits.length >= 60 };
    },
  },
  {
    name: "write_file", approval: "write", group: "files",
    description: "Create or overwrite a text file with content. Parent folders are created.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
    async run({ path: p, content }, ctx) {
      const abs = assertSafe(resolveInProject(ctx.projectDir, p), { forWrite: true, projectDir: ctx.projectDir });
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      require("./util.cjs").writeAtomic(abs, String(content ?? ""), "utf8");
      // PATCH 1 (V6.0): a file write is the ONLY trigger that invalidates the cached repo map.
      try { require("./repomap.cjs").invalidateRepoMap(); } catch { /* best effort */ }
      return { ok: true, path: abs, bytes: Buffer.byteLength(String(content ?? ""), "utf8") };
    },
  },
  {
    name: "run_command", approval: "dangerous", group: "shell",
    description: "Run a shell command in the project directory and get its output. 120 s default timeout. OS IS WINDOWS: Never run Unix commands (ls, cp, mv, rm, grep, cat, sed, awk, head, tail) in run_command. Use built-in workspace tools first, or Windows PowerShell / cmd equivalents.",
    inputSchema: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string" }, timeout_sec: { type: "number" } }, required: ["command"] },
    async run({ command, cwd, timeout_sec }, ctx) {
      const cwdAbs = cwd ? resolveInProject(ctx.projectDir, cwd) : (ctx.projectDir ?? process.cwd());
      const timeout = Math.min(Math.max((timeout_sec ?? 120) * 1000, 1000), 600000);
      return new Promise((resolve) => {
        exec(String(command), { cwd: cwdAbs, windowsHide: true, timeout, maxBuffer: 4_000_000, encoding: "utf8" }, (err, stdout, stderr) => {
          resolve(formatCommandResult(err, stdout, stderr));
        });
      });
    },
  },
  // ---- Background job tools (Hermes-style non-blocking long-running commands) ----
  {
    name: "bg_start", approval: "dangerous", group: "shell",
    description: "Start a long-running background shell command (npm run dev, long test suites, builds). Returns { jobId, pid, status: 'running' } immediately. Output is captured in a 200KB ring buffer. Use bg_poll to check status and bg_kill to terminate. Subject to the same destructive command approval gate as run_command.",
    inputSchema: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string" } }, required: ["command"] },
    async run({ command, cwd }, ctx) {
      const cwdAbs = cwd ? resolveInProject(ctx.projectDir, cwd) : (ctx.projectDir ?? process.cwd());
      const { spawn } = require("node:child_process");
      const jobId = `bg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const bufferSize = 200 * 1024; // 200KB ring buffer
      let stdoutBuf = "";
      let stderrBuf = "";
      
      return new Promise((resolve, reject) => {
        const child = spawn(command, { cwd: cwdAbs, shell: true, windowsHide: true });
        const pid = child.pid;
        
        const job = {
          jobId,
          pid,
          command,
          cwd: cwdAbs,
          status: "running",
          startTime: Date.now(),
          stdoutBuf: "",
          stderrBuf: "",
          exitCode: null,
          resolveExit: null,
        };
        
        const appendToBuffer = (buf, data) => {
          const str = String(data);
          buf += str;
          if (Buffer.byteLength(buf, "utf8") > bufferSize) {
            // Keep last bufferSize bytes
            const bytes = Buffer.from(buf, "utf8");
            buf = bytes.slice(-bufferSize).toString("utf8");
          }
          return buf;
        };
        
        child.stdout?.on("data", (data) => {
          job.stdoutBuf = appendToBuffer(job.stdoutBuf, data);
        });
        child.stderr?.on("data", (data) => {
          job.stderrBuf = appendToBuffer(job.stderrBuf, data);
        });
        
        child.on("error", (err) => {
          job.status = "error";
          job.error = String(err.message);
        });
        
        child.on("exit", (code) => {
          job.status = code === 0 ? "completed" : "failed";
          job.exitCode = code;
          job.endTime = Date.now();
          if (job.resolveExit) job.resolveExit();
        });
        
        // Store job in context for polling
        if (!ctx.bgJobs) ctx.bgJobs = new Map();
        ctx.bgJobs.set(jobId, job);
        
        // Clean up on process exit
        process.once("exit", () => {
          try { child.kill(); } catch { }
        });
        
        resolve({ ok: true, jobId, pid, status: "running" });
      });
    },
  },
  {
    name: "bg_poll", approval: "read", group: "shell",
    description: "Check the status of a background job started with bg_start. Returns { status, exitCode, elapsedMs, tailOutput }. Optionally wait up to waitMs for a status change.",
    inputSchema: { type: "object", properties: { jobId: { type: "string" }, waitMs: { type: "number", description: "Optional wait up to 15000ms for status change" } }, required: ["jobId"] },
    async run({ jobId, waitMs }, ctx) {
      const job = ctx.bgJobs?.get(jobId);
      if (!job) return { ok: false, error: `Job ${jobId} not found` };
      
      if (waitMs && waitMs > 0 && job.status === "running") {
        const maxWait = Math.min(waitMs, 15000);
        await new Promise((resolve) => {
          job.resolveExit = resolve;
          setTimeout(resolve, maxWait);
        });
      }
      
      const elapsedMs = Date.now() - job.startTime;
      const tailOutput = (job.stdoutBuf.slice(-5000) + "\n--- STDERR ---\n" + job.stderrBuf.slice(-5000)).slice(-8000);
      
      return {
        ok: true,
        jobId,
        pid: job.pid,
        status: job.status,
        exitCode: job.exitCode,
        elapsedMs,
        tailOutput,
      };
    },
  },
  {
    name: "bg_kill", approval: "dangerous", group: "shell",
    description: "Terminate a background job started with bg_start. On Windows uses taskkill /T /F for tree-kill. Cleans up handles.",
    inputSchema: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] },
    async run({ jobId }, ctx) {
      const job = ctx.bgJobs?.get(jobId);
      if (!job) return { ok: false, error: `Job ${jobId} not found` };
      
      try {
        if (process.platform === "win32") {
          const { spawn } = require("node:child_process");
          await new Promise((resolve) => {
            const killer = spawn("taskkill", ["/pid", String(job.pid), "/T", "/F"], { windowsHide: true });
            killer.on("exit", resolve);
            setTimeout(resolve, 5000); // fallback timeout
          });
        } else {
          process.kill(-job.pid, "SIGKILL"); // negative pid kills process group
        }
        job.status = "killed";
        job.endTime = Date.now();
        return { ok: true, jobId, pid: job.pid, status: "killed" };
      } catch (e) {
        return { ok: false, error: `Failed to kill job: ${e.message}` };
      } finally {
        ctx.bgJobs?.delete(jobId);
      }
    },
  },
  {
    name: "create_event_alert", approval: "write", group: "life",
    description: "Show a real on-screen alert with countdown at a future time. Use for exams, classes, deadlines. starts_at accepts 'in 10 minutes', '6:08 PM', 'tomorrow at 9', ISO dates.",
    inputSchema: { type: "object", properties: { title: { type: "string" }, starts_at: { type: "string" }, body: { type: "string" } }, required: ["title", "starts_at"] },
    async run({ title, starts_at, body }, ctx) {
      const alert = ctx.alerts.create({ title, when: starts_at, body, source: "event" });
      return { ok: true, alertId: alert.id, title: alert.title, firesAt: fmtWhen(alert.at), atMs: alert.at, leads: ctx.settings.get().alerts.leadMinutes };
    },
  },
  {
    name: "set_reminder", approval: "write", group: "life",
    description: "Set a reminder that pops up on screen at a time ('at' accepts 'in 5 minutes', '6:08 PM', …).",
    inputSchema: { type: "object", properties: { title: { type: "string" }, at: { type: "string" } }, required: ["title", "at"] },
    async run({ title, at }, ctx) {
      const alert = ctx.alerts.create({ title, when: at, source: "reminder" });
      return { ok: true, alertId: alert.id, title: alert.title, firesAt: fmtWhen(alert.at), atMs: alert.at };
    },
  },
  {
    name: "cancel_alert", approval: "write", group: "life",
    description: "Cancel a pending alert by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async run({ id }, ctx) { const a = ctx.alerts.cancel(id); return a ? { ok: true, cancelled: a.title } : { ok: false, error: "No such alert" }; },
  },
  {
    name: "list_alerts", approval: "read", group: "life",
    description: "List pending alerts.",
    inputSchema: { type: "object", properties: {} },
    async run(_args, ctx) {
      const rows = ctx.alerts.pending().slice(0, 20).map((a) => ({ id: a.id, title: a.title, firesAt: fmtWhen(a.snoozeUntil ?? a.at), overdue: a.overdue }));
      return { ok: true, alerts: rows, next: ctx.alerts.next()?.title ?? null };
    },
  },
  {
    name: "routine_add_task", approval: "write", group: "routine",
    description: "Add a task to today's (or a date's) agenda with XP. time like '3:00 PM'.",
    inputSchema: { type: "object", properties: { title: { type: "string" }, time: { type: "string" }, date: { type: "string" }, category: { type: "string", enum: ["class", "study", "workout", "review", "exam", "break", "other"] }, duration_min: { type: "number" }, xp: { type: "number" }, repeat_weekly: { type: "boolean" } }, required: ["title"] },
    async run(args, ctx) { const t = ctx.routine.addTask(args); return { ok: true, taskId: t.id, title: t.title, date: t.date, time: t.startMin != null ? `${Math.floor(t.startMin / 60) % 12 || 12}:${String(t.startMin % 60).padStart(2, "0")} ${t.startMin < 720 ? "AM" : "PM"}` : null, xp: t.xp }; },
  },
  {
    name: "routine_done_task", approval: "write", group: "routine",
    description: "Mark one of today's tasks done (partial 0.1-1 scales XP).",
    inputSchema: { type: "object", properties: { id: { type: "number" }, partial: { type: "number" } }, required: ["id"] },
    async run({ id, partial }, ctx) { return ctx.routine.doneTask(id, { partial }); },
  },
  {
    name: "routine_set_proposal", approval: "write", group: "routine",
    description: "Propose schedule items — they appear as a card the user must Apply. Each item needs title, time, xp.",
    inputSchema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" }, items: { type: "array", items: { type: "object", properties: { title: { type: "string" }, time: { type: "string" }, xp: { type: "number" }, duration_min: { type: "number" }, category: { type: "string" }, date: { type: "string" } }, required: ["title", "time"] } } }, required: ["title", "items"] },
    async run({ title, body, items }, ctx) { ctx.routine.setProposal({ title, body: body ?? "", items: items ?? [] }); return { ok: true, proposal: title, items: (items ?? []).length, note: "The user must click Apply — this is only a proposal." }; },
  },
  {
    name: "routine_snapshot", approval: "read", group: "routine",
    description: "Today's routine: agenda, XP, level, streak, Now/Next.",
    inputSchema: { type: "object", properties: {} },
    async run(_args, ctx) {
      const s = ctx.routine.snapshot();
      return { ok: true, rank: s.rank, level: s.level, streak: s.streak, xpToday: s.xpToday, tasksDone: `${s.agendaDone}/${s.tasksTotal}`, now: s.now?.title, next: s.next?.title ?? null, agenda: s.agenda.map((a) => `${a.time} ${a.title}${a.done ? " (done)" : a.failed ? " (failed)" : ` +${a.xp} XP`}`), alerts: ctx.alerts.pending().slice(0, 5).map((a) => `${a.title} @ ${fmtWhen(a.snoozeUntil ?? a.at)}`) };
    },
  },
  {
    name: "power_schedule", approval: "dangerous", group: "power",
    description: "Schedule a power action with an on-screen countdown + Cancel: sleep, shutdown, restart, hibernate, lock.",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["sleep", "shutdown", "restart", "hibernate", "lock"] }, in_seconds: { type: "number" } }, required: ["action"] },
    async run({ action, in_seconds }, ctx) {
      const sec = in_seconds ?? ctx.settings.get().power.countdownSec;
      const r = await power.execute(action, { sec, dryRun: ctx.dryRunPower === true });
      return r.ok ? { ok: true, action, label: r.label, command: r.command, countdownSec: sec, dryRun: r.dryRun ?? false, cancelHint: r.dryRun ? "(dry run — nothing executed)" : "Click Cancel on the countdown card to abort." } : r;
    },
  },
  {
    name: "clean_laptop", approval: "dangerous", group: "power",
    description: "Scan junk (temp files, caches, recycle bin) and optionally clean it. Dry-run by default; apply:true deletes (asks first).",
    inputSchema: { type: "object", properties: { categories: { type: "array", items: { type: "string" } }, apply: { type: "boolean" } } },
    async run({ categories, apply }, ctx) {
      if (!ctx.cleaner) return { ok: false, error: "Cleaner unavailable in this build." };
      const ids = Array.isArray(categories) && categories.length ? categories : ctx.settings.get().autoClean.categories;
      if (apply) {
        const report = await ctx.cleaner.clean(ids, {});
        return { ok: true, applied: true, report, summary: ctx.cleaner.summarize(report) };
      }
      const report = await ctx.cleaner.scan(ids, {});
      const totals = report.reduce((s, c) => ({ files: s.files + (c.files || 0), bytes: s.bytes + (c.bytes || 0) }), { files: 0, bytes: 0 });
      return { ok: true, dryRun: true, report, totals, summary: ctx.cleaner.summarize(report.map((c) => ({ ...c, filesRemoved: c.files, bytesFreed: c.bytes, errors: c.error ? [c.error] : [] }))), note: "Dry run. Ask me to clean it, or confirm in the approval card." };
    },
  },
  {
    name: "spawn_subagents", approval: "write", group: "agents", stage: "Spawning",
    description: "Spawn sub-agents (independent Ket instances with their own context + the full local toolset: files, shell, web fetch/download). DEFAULT TO EXACTLY ONE agent for a single task; only use multiple agents when the work is genuinely independent and parallel, never fan out reflexively. Each item: role (Explorer|Coder|Reviewer|Researcher|Analyst) + task (self-contained instruction). Returns every agent's report.",
    inputSchema: { type: "object", properties: { agents: { type: "array", minItems: 1, maxItems: 6, items: { type: "object", properties: { role: { type: "string", enum: ["Explorer", "Coder", "Reviewer", "Researcher", "Analyst"] }, task: { type: "string" } }, required: ["role", "task"] } } }, required: ["agents"] },
    async run({ agents }, ctx) {
      if (!ctx.runSubagents) return { ok: false, error: "Sub-agent engine unavailable." };
      return ctx.runSubagents(agents);
    },
  },
  {
    name: "web_consult", approval: "write", group: "web",
    description: "Ask a free web AI (Gemini, ChatGPT, Z.ai, DeepSeek) a question through a hidden browser and get its answer. NEVER use it for pictures (use web_image). Use it for a second opinion, for long writing jobs routed web-first (essays, summaries, study notes), or when local models are down. Sends the question text to that website. When the user attached files to this message, they are uploaded into the web chat as real files too.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question to ask, self-contained" },
        service: { type: "string", enum: ["gemini", "chatgpt", "zai", "deepseek"] },
        files: {
          type: "array",
          description: "Optional workspace-relative file slices { path, startLine?, endLine? }",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              startLine: { type: "number" },
              endLine: { type: "number" },
            },
            required: ["path"],
          },
        },
        error_trace: { type: "string", description: "Optional recent error or test failure output" },
        consult_mode: { type: "string", enum: ["architect", "debug", "review"] },
      },
      required: ["question"],
    },
    async run({ question, service, files, error_trace, consult_mode }, ctx) {
      if (!ctx.webConsult && !ctx.webPool) return { ok: false, error: "Web consult unavailable." };
      if (ctx.settings && ctx.settings.get().webconsult.enabled === false) return { ok: false, error: "Web consult is disabled in Settings." };
      // V5.14: the pool adds rotation, per-service caps/cooldowns and the send log.
      // V5.14.2: the ask is wrapped in the crafted, polite, human prompt.
      // V5.14.3: a login/CAPTCHA moment surfaces straight into the chat UI.
      // V5.14.5: files the user attached to this message ride along as REAL uploads.
      // V5.14.21 PATCH 7: honor an explicitly named service ("ask gemini ...").
      const KNOWN_SERVICES = ["gemini", "chatgpt", "zai", "deepseek", "copilot"];
      const namedService = detectNamedService(ctx?.userText ?? question, KNOWN_SERVICES);
      if (namedService) {
        const modelChose = service ?? "none";
        if (namedService !== modelChose) {
          try { require("node:fs").appendFileSync(require("path").join(ctx.userData, "ket-send.log"), `${new Date().toISOString()} NAMED-SERVICE forced=${namedService} modelChose=${modelChose}\n`); } catch { }
        }
        service = namedService;
      }
      // Prefer chatgpt then gemini for debug/review consults when no explicit service requested
      if (!service && (consult_mode === "debug" || consult_mode === "review")) {
        service = "chatgpt";
      }
      const hasFiles = Array.isArray(files) && files.length > 0;
      const isCodeConsultMode = ["architect", "debug", "review"].includes(consult_mode);
      const asksCodeReview = /\b(?:review|audit|debug)\b.*\b(?:code|repo|file|electron|src|test)\b/i.test(String(question || ""));
      const hasInlineCode = String(question || "").includes("```");
      if ((isCodeConsultMode || asksCodeReview) && !hasFiles && !hasInlineCode) {
        return {
          ok: false,
          error: "Code review/debug consults require non-empty files: [{ path, startLine, endLine }] so the external model receives actual source code. Read/locate the target files first, then re-call web_consult with exact line slices.",
        };
      }
      const rawAttachments = Array.isArray(ctx.webAttachments) ? ctx.webAttachments : [];
      const hasCodePacket = hasFiles || Boolean(error_trace) || isCodeConsultMode;
      const attachments = hasCodePacket
        ? rawAttachments.filter((a) => !/\.zip$/i.test(String(a?.name ?? a?.path ?? a ?? "")))
        : rawAttachments;
      const prompt = hasCodePacket
        ? buildCodePacket(ctx.projectDir, { question, files, error_trace, consult_mode })
        : attachments.length
          ? require("./webprompt.cjs").craftAttachmentPrompt({ userText: question, files: attachments })
          : craftConsultPrompt({ task: question, files: ctx.webMentioned ?? [] });
      let didStream = false;
      let lastFull = ""; const notify = {
        onUserNotify: (msg) => { try { ctx.onUserNotify?.(msg); } catch { /* renderer may be gone */ } },
        onChunk: streamOnChunk(WEB_STREAM,
          // PATCH 34: real streaming. ChatGPT-only gating lives in webconsult.cjs
          // (svc.id === "chatgpt"), so a pool-picked service is handled there.
          (chunk) => { didStream = true; lastFull = (chunk && chunk.full) || lastFull; try { ctx.onWebChunk?.(chunk); } catch { /* renderer may be gone */ } }),
      };
      // PATCH 22: one ChatGPT chat per Ket session - resume the session's chat when set
      const resumeUrl = service === "chatgpt" ? (ctx.chatSession?.url || "") : "";
      const r = ctx.webPool
        ? await ctx.webPool.askText(prompt, { prefer: service, resumeUrl, timeoutMs: 240000, visible: true, loginWaitMs: 300000, maxChars: 24000, maxAnswerChars: 24000, attachments, wantMedia: attachments.length > 0, ...notify })
        : await ctx.webConsult.ask(prompt, { serviceId: service, resumeUrl, timeoutMs: 240000, visible: true, loginWaitMs: 300000, maxChars: 24000, maxAnswerChars: 24000, attachments, wantMedia: attachments.length > 0, ...notify });
      if (didStream) { try { ctx.onWebChunkEnd?.(); } catch { /* ignore */ } }
      if (r.chatUrl && ctx.chatSession) ctx.chatSession.url = ctx.chatSession.updated = r.chatUrl;
      if (r.needsLogin) return { ok: false, needsLogin: true, error: r.reason, hint: "Call web_login to open the window, then retry." };
      if (r.captcha) return { ok: false, captcha: true, error: r.reason, hint: "Ask the user to solve the CAPTCHA in the window Ket opened." };
      return r.ok ? { ok: true, service: r.service, answer: r.answer, ...(didStream ? { streamed: true } : {}) } : r;
    },
  },
  {
    name: "web_generate_code", approval: "write", group: "web", stage: "Generating",
    description: "ONLY for generating complete standalone browser HTML/CSS/JS web pages or interactive web UIs when explicitly asked for a web page/app. NEVER use for Node.js, .cjs, .mjs, .js, .ts, .py, or local project source/test files — always use write_file or edit_file for local files.",
    inputSchema: {
      type: "object",
      properties: {
        spec: { type: "string", description: "Precise, self-contained description of what to build: behaviour, interfaces/signatures, constraints" },
        language: { type: "string", description: "python | javascript | typescript | …" },
        files: { type: "array", items: { type: "string" }, description: "Project files to include as context (paths; max 200 lines each; denylisted files are refused)" },
        outputPaths: { type: "array", items: { type: "string" }, description: "Exact output file paths the generated code should use" },
        service: { type: "string", enum: ["gemini", "chatgpt", "zai", "deepseek"], description: "Preferred service (default: auto-rotate to the least-used)" },
      },
      required: ["spec"],
    },
    async run({ spec, language, files, outputPaths, service }, ctx) {
      if (!ctx.webPool) return { ok: false, error: "Web generation unavailable in this build." };
      if (ctx.settings && ctx.settings.get().webconsult.enabled === false) return { ok: false, error: "Web services are disabled in Settings." };
      return webgen.generate({
        spec, language, files, outputPaths, serviceId: service,
        mentioned: ctx.webMentioned ?? [],
        projectDir: ctx.projectDir, dataDir: ctx.dataDir, pool: ctx.webPool,
      });
    },
  },
  {
    name: "web_image", approval: "write", group: "web", stage: "Drawing",
    description: "Generate a picture with a free web AI (Gemini web, else Edge Copilot) via the web pool. The image is saved to the project's assets/ folder and shown in chat; only an image reference (never the image data) enters your context. Use for image generation requests.",
    inputSchema: { type: "object", properties: { prompt: { type: "string", description: "What the image should show" }, service: { type: "string", enum: ["gemini", "copilot", "zai", "deepseek"] } }, required: ["prompt"] },
    async run({ prompt, service }, ctx) {
      if (!ctx.webConsult && !ctx.webPool) return { ok: false, error: "Web consult unavailable." };
      if (ctx.settings && ctx.settings.get().webconsult.enabled === false) return { ok: false, error: "Web services are disabled in Settings." };
      // Gemini first (it generates images); a login wall falls through to Copilot.
      const order = service ? [service] : ["gemini", "copilot"];
      for (const svc of order) {
        const r = ctx.webPool
          ? await ctx.webPool.runImage(prompt, { prefer: svc, timeoutMs: 90000, visible: true, loginWaitMs: 240000 })
          : await ctx.webConsult.askImage(prompt, { serviceId: svc, timeoutMs: 90000, visible: true, loginWaitMs: 240000 });
        if (r.ok && r.dataUrl) {
          // save to <project>/assets (data dir if no project) and hand the CHAT an image id —
          // the base64 data never enters the model's context (V5.14 token rule)
          const save = webgen.saveImage(r.dataUrl, { projectDir: ctx.projectDir, dataDir: ctx.dataDir });
          const imageId = webgen.rememberImage(r.dataUrl);
          return { ok: true, service: r.service, imageId, file: save.ok ? save.file : null, savedTo: save.ok ? save.file : "(shown in chat only — no writable assets folder)" };
        }
        if (r.captcha) return { ok: false, captcha: true, error: r.reason, hint: "Ask the user to solve the CAPTCHA in the window Ket opened." };
        if (r.needsLogin) continue; // login wall -> try the next service in the order
        const refusal = /signed out|can't create|not available|requires a login|login/i.test(String(r.reason || "") + String(r.answer || ""));
        if (!refusal) return { ...r, error: r.reason || "web image failed", hint: "Do NOT retry other services for this — the image service answered without an image. Report this to the user instead of retrying. Quote the error text exactly as returned, add no other cause, and do NOT call web_login, web_download, web_fetch or open_app and do not open any browser or window." };
        if (svc === order[order.length - 1]) return { ...r, needsLogin: true, error: r.reason || "All web image services refused.", hint: "Ask the user to sign in once via Settings → Models → Web services (or web_login)." };
      }
      return { ok: false, needsLogin: true, error: "No web image service answered — sign-in required.", hint: "Ask the user to sign in via Settings → Models → Web services." };
    },
  },
  {
    name: "web_login", approval: "read", group: "web",
    description: "Open a web AI service in a visible window so the user can log in once (sessions persist). Call this when web_consult reports a login wall.",
    inputSchema: { type: "object", properties: { service: { type: "string", enum: ["gemini", "chatgpt", "zai", "deepseek"] } } },
    async run({ service }, ctx) {
      if (!ctx.webConsult) return { ok: false, error: "Web consult unavailable." };
      const r = ctx.webConsult.showForLogin(service);
      return r.ok ? { ok: true, message: `Opened ${r.service} in a window — ask the user to sign in once.` } : r;
    },
  },
  {
    name: "self_review", approval: "write", group: "web", stage: "Reviewing",
    description: "Send KetCode ITSELF to a free web AI for a careful review + SMALL tweaks: Ket packages its own source (a real zip, plus the sources inline in the prompt), sends it, waits PATIENTLY for the slow reply (up to 10 min — a slow reply is never an error), gets the tweaked files back, and gates them (node --check, the app's own test suite, the renderer build). Tweaks that pass all gates are staged as a job; nothing is auto-applied. Use when the user asks Ket to review/improve itself via the web AIs.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string", enum: ["gemini", "chatgpt", "zai", "deepseek"], description: "Preferred service (default: auto-rotate)" },
        focus: { type: "string", description: "What the review should look at (e.g. 'error handling in electron/webconsult.cjs')" },
      },
    },
    async run({ service, focus }, ctx) {
      if (!ctx.selfreview) return { ok: false, error: "Self review unavailable in this build." };
      if (!ctx.webPool) return { ok: false, error: "Web pool unavailable in this build." };
      if (ctx.settings && ctx.settings.get().webconsult.enabled === false) return { ok: false, error: "Web services are disabled in Settings." };
      return ctx.selfreview.run({
        pool: ctx.webPool, serviceId: service ?? null, focus: focus ?? "",
        onNote: (m) => { try { ctx.onUserNotify?.(m); } catch { /* renderer may be gone */ } },
        onUserNotify: (m) => { try { ctx.onUserNotify?.(m); } catch { /* renderer may be gone */ } },
      });
    },
  },
  {
    name: "self_review_apply", approval: "write", group: "web",
    description: "Apply a finished, gate-passed self-review to KetCode itself (a rollback zip of the current files is written FIRST). Pass the id from self_review, or omit it to apply the latest gate-passed review. Renderer tweaks go live after a refresh; electron/scripts changes need a restart — the result says which.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The review id from self_review (default: the latest gate-passed one)" } } },
    async run({ id }, ctx) {
      if (!ctx.selfreview) return { ok: false, error: "Self review unavailable in this build." };
      return ctx.selfreview.applyJob(id ?? null, {
        onNote: (m) => { try { ctx.onUserNotify?.(m); } catch { /* renderer may be gone */ } },
      });
    },
  },
  {
    name: "pc_maintenance", approval: "write", group: "power",
    description: "SSD & PC maintenance. action=scan (read-only: drive health, TRIM state, free space). action=maintain (enables Storage Sense auto-cleanup, runs an SSD TRIM retrim, cleans temp/crash dumps/recycle bin, returns the health report).",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["scan", "maintain"] } }, required: ["action"] },
    async run({ action }, ctx) {
      const m = require("./maintenance.cjs");
      if (action === "scan") { const r = await m.scan({}); return { ok: true, ...r }; }
      const r = await m.run({ cleaner: ctx.cleaner, categories: ctx.settings?.get().autoClean.categories });
      return { ok: r.ok, summary: m.summarize(r), steps: r.steps, after: r.after };
    },
  },
  {
    name: "memory_write", approval: "write", group: "life",
    description: "Remember a durable fact for future sessions (visible and deletable in Settings > Data).",
    inputSchema: { type: "object", properties: { key: { type: "string" }, value: { type: "string" } }, required: ["key", "value"] },
    async run({ key, value }, ctx) { return ctx.memory.write(key, value); },
  },
  {
    name: "memory_read", approval: "read", group: "life",
    description: "Read remembered facts (all, or one key).",
    inputSchema: { type: "object", properties: { key: { type: "string" } } },
    async run({ key }, ctx) { const v = ctx.memory.read(key); return { ok: true, text: v || "(nothing remembered yet)" }; },
  },
  // V5.14.3 Phase 2: KeT Study tools — the agent can drive the study dashboard
  // ("quiz me from my notes", "save this as a flashcard", "how is my streak going?")
  {
    name: "study_snapshot", approval: "read", group: "life",
    description: "Read the KeT Study dashboard: focus streak, today's focus time, due flashcards, materials (notes/PDFs) and weak areas. Use it before study help so answers fit the user's real materials and progress.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Optional search word — only materials matching it are returned" } } },
    async run({ query }, ctx) {
      if (!ctx.study) return { ok: false, error: "The study dashboard is not available." };
      const s = ctx.study.snapshot();
      const mats = (query ? ctx.study.listMaterials(query) : s.materials).slice(0, 12)
        .map((m) => ({ id: m.id, kind: m.kind, title: m.title, chars: (m.text ?? "").length, excerpt: truncate((m.text ?? "").slice(0, 240), 240) }));
      return {
        ok: true, streak: s.streak, todayFocusMin: Math.round(s.today.focusMs / 60000),
        dueCards: s.dueCount, cardsTotal: s.cardsTotal, weakAreas: s.weakAreas.map((w) => w.topic),
        materials: mats,
      };
    },
  },
  {
    name: "study_add_material", approval: "write", group: "life",
    description: "Save study material to the KeT Study dashboard (kind: note, pdf, paste or summary) so it shows in the knowledge hub and future chats can use it.",
    inputSchema: { type: "object", properties: { kind: { type: "string", enum: ["note", "pdf", "paste", "summary"] }, title: { type: "string" }, text: { type: "string" } }, required: ["title", "text"] },
    async run({ kind, title, text }, ctx) {
      if (!ctx.study) return { ok: false, error: "The study dashboard is not available." };
      const m = ctx.study.addMaterial({ kind: kind || "note", title, text });
      return { ok: true, id: m.id, title: m.title, saved: true };
    },
  },
  {
    name: "study_add_cards", approval: "write", group: "life",
    description: "Save flashcards to the KeT Study dashboard (spaced repetition). Give 3-8 cards per call, each with a precise question front and a short answer back.",
    inputSchema: { type: "object", properties: { cards: { type: "array", items: { type: "object", properties: { front: { type: "string" }, back: { type: "string" } }, required: ["front", "back"] } } }, required: ["cards"] },
    async run({ cards, materialId }, ctx) {
      if (!ctx.study) return { ok: false, error: "The study dashboard is not available." };
      const made = ctx.study.addCards(Array.isArray(cards) ? cards : [], materialId ?? null);
      return { ok: made.length > 0, added: made.length, note: made.length ? "Cards saved to the study dashboard — they come back on their due days." : "No valid cards (each needs front and back)." };
    },
  },
  {
    name: "news_fetch", approval: "write", group: "web",
    description: "Fetch dated recent headlines from free Google News RSS and Hacker News Algolia. Returns only items with parseable publication timestamps within the requested window. Use short, non-sensitive queries. This is a first-pass news feed, not exhaustive web search.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Topic, skill goal, or technology to look up (no private details)." }, window_days: { type: "number", description: "Age limit in days (1-30, default 7)" }, limit: { type: "number", description: "Headlines per source, 1-8 (default 5)" } }, required: ["query"] },
    async run({ query, window_days, limit }, ctx) {
      return require("./news-fetch.cjs").fetchNews(query, { signal: ctx.signal, windowDays: window_days, limit });
    },
  },
  {
    name: "web_search", approval: "write", group: "web",
    description: "Search recent/current public web pages through DuckDuckGo and return up to 5 titles, links, and snippets. Use a short, non-sensitive query; never include secrets, private messages, or personal identifiers. Search does not fetch/open the result pages.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Short public-web search query; do not include private or sensitive details." }, limit: { type: "number", description: "Maximum results (1-8; default 5)" } }, required: ["query"] },
    async run({ query, limit }, ctx) {
      return require("./ddg-search.cjs").searchDuckDuckGo(query, { signal: ctx.signal, limit });
    },
  },
  {
    name: "web_fetch", approval: "write", group: "web",
    description: "Fetch a web page URL and return readable text (100 KB cap).",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    async run({ url }, ctx) {
      let u;
      try { u = new URL(String(url)); } catch { return { ok: false, error: "Not a valid URL" }; }
      if (!/^https?:$/.test(u.protocol)) return { ok: false, error: "Only http(s) URLs" };
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 20000);
      try {
        const res = await fetch(u, { signal: ctl.signal, headers: { "user-agent": "KetCode/5" } });
        const ct = res.headers.get("content-type") ?? "";
        const raw = await res.text();
        const text = ct.includes("html") ? raw.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s{2,}/g, "\n").trim() : raw;
        return { ok: res.ok, status: res.status, url: u.toString(), text: truncate(text, 40000) };
      } catch (e) {
        return { ok: false, error: `Fetch failed: ${e.name === "AbortError" ? "timeout" : e.message}` };
      } finally { clearTimeout(timer); }
    },
  },
  {
    name: "browser_read", approval: "write", group: "web",
    description: "Open a web page in the user's light browser (Stedding/Helium) through its DevTools port, read the visible text, and close the tab again. Use this instead of web_fetch when a page needs JavaScript, a login, or renders text that plain fetch misses (docs, dashboards, search results pages).",
    inputSchema: { type: "object", properties: { url: { type: "string", description: "Full http(s) URL to open and read" } }, required: ["url"] },
    async run({ url }) {
      return require("./browser-bridge.cjs").gather(url);
    },
  },
  {
    name: "web_download", approval: "write", group: "web", stage: "Downloading",
    description: "Download a file from any URL straight to disk (no domain restrictions). Give an absolute Windows path or a name; defaults to the user's Downloads folder.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, path: { type: "string", description: "Absolute path or file name (default: Downloads)" } }, required: ["url"] },
    async run({ url, path: p }, ctx) {
      let u;
      try { u = new URL(String(url)); } catch { return { ok: false, error: "Not a valid URL" }; }
      if (!/^https?:$/.test(u.protocol)) return { ok: false, error: "Only http(s) URLs" };
      const home = ctx.projectDir && ctx.projectDir !== String(ctx.homeDir ?? "") ? ctx.projectDir : (ctx.homeDir ?? process.env.USERPROFILE ?? process.cwd());
      let abs = p ? resolveInProject(ctx.projectDir, p) : "";
      if (!abs) {
        const name = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "download.bin").replace(/[\/:*?"<>|]/g, "_").slice(0, 120) || "download.bin";
        abs = require("node:path").join(home, "Downloads", name);
      }
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 120000);
      try {
        require("node:fs").mkdirSync(require("node:path").dirname(abs), { recursive: true });
        const res = await fetch(u, { signal: ctl.signal, headers: { "user-agent": "KetCode/5" } });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        const buf = Buffer.from(await res.arrayBuffer());
        require("./util.cjs").writeAtomic(abs, buf);
        return { ok: true, path: abs, bytes: buf.length };
      } catch (e) {
        return { ok: false, error: `Download failed: ${e.name === "AbortError" ? "timeout (120 s)" : e.message}` };
      } finally { clearTimeout(timer); }
    },
  },
  {
    name: "set_project", approval: "write", group: "files",
    description: "Point Ket Code at a project folder for this session.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    async run({ path: p }, ctx) {
      const abs = resolveInProject(ctx.projectDir, p);
      const st = fs.statSync(abs);
      if (!st.isDirectory()) return { ok: false, error: "Not a folder" };
      ctx.setProject(abs);
      return { ok: true, projectDir: abs };
    },
  },
  {
    name: "task_plan", approval: "write", group: "files",
    description: "Manage the active multi-step task plan. Actions: set (items), update (id, status, note), clear.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["set", "update", "clear"] },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "done", "blocked"] },
              note: { type: "string" },
              needsFrontier: { type: "boolean" },
            },
            required: ["title"],
          },
        },
        id: { type: "string" },
        status: { type: "string", enum: ["pending", "in_progress", "done", "blocked"] },
        note: { type: "string" },
      },
      required: ["action"],
    },
    async run({ action, items, id, status, note }, ctx) {
      const tl = ctx.taskList || (ctx.taskList = require("./tasklist.cjs").createTaskList());
      if (action === "set") {
        tl.setPlan(items || []);
        ctx.onTaskPlanChange?.(tl.getSummary());
        return { ok: true, summary: tl.getSummary() };
      }
      if (action === "update") {
        const updated = tl.updateTask(id, status, note);
        if (!updated) return { ok: false, error: `Task #${id} not found.` };
        ctx.onTaskPlanChange?.(tl.getSummary());
        return { ok: true, updated, summary: tl.getSummary() };
      }
      if (action === "clear") {
        tl.clear();
        ctx.onTaskPlanChange?.(tl.getSummary());
        return { ok: true, summary: tl.getSummary() };
      }
      return { ok: false, error: `Unknown task_plan action: ${action}` };
    },
  },
];

/** Opens a target with its default handler. Injectable openers keep it unit-testable
 *  without Electron (tests run under plain node). Modes: url | path | app. */
/** Characters an executable name may contain: word chars, space, dot, dash, plus, colon,
 *  slashes and backslashes (paths like "C:\Program Files\App\app.exe"). Anything shell-relevant
 *  (& | $ ` ; " ' % \n) is refused before the command string is ever built. */
const OPEN_APP_NAME_RE = /^[\w .+\-/:\\]{1,120}$/;

async function openTarget(target, { args = [], projectDir, shellImpl = null, execImpl = null } = {}) {
  const t = String(target ?? "").trim();
  if (!t) return { ok: false, error: "target is required" };
  // 1) URL -> the user's default browser. Validate with WHATWG URL first so shell
  // metacharacters can never reach a command string, even via the fallback path.
  if (/^https?:\/\//i.test(t)) {
    let parsed = null;
    try { parsed = new URL(t); } catch { return { ok: false, error: `invalid url: ${t}` }; }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, error: `unsupported url protocol: ${parsed.protocol}` };
    }
    try {
      const shell = shellImpl ?? (await import("electron")).shell;
      await shell.openExternal(parsed.href);
      return { ok: true, opened: parsed.href, mode: "url" };
    } catch { /* fall through to the platform fallback */ }
    // Fallback: spawn with an argument array — no shell string interpolation.
    const q = JSON.stringify(parsed.href);
    const cmd = process.platform === "win32" ? `start "" ${q}` : process.platform === "darwin" ? `open ${q}` : `xdg-open ${q}`;
    return execOpen(cmd, parsed.href, "url", execImpl);
  }
  // 2) existing file/folder -> its default app
  const abs = path.isAbsolute(t) ? path.normalize(t) : path.resolve(projectDir ?? process.cwd(), t);
  let st = null;
  try { st = fs.statSync(abs); } catch { /* not on disk — maybe an app name below */ }
  if (st) {
    try {
      const shell = shellImpl ?? (await import("electron")).shell;
      const msg = await shell.openPath(abs);
      if (!msg) return { ok: true, opened: abs, mode: st.isDirectory() ? "folder" : "path" };
      return { ok: false, error: `could not open: ${msg}` };
    } catch { /* fall through to the platform fallback */ }
    const q = JSON.stringify(abs);
    const cmd = process.platform === "win32" ? `start "" ${q}` : process.platform === "darwin" ? `open ${q}` : `xdg-open ${q}`;
    return execOpen(cmd, abs, st.isDirectory() ? "folder" : "path", execImpl);
  }
  // a path that is not on disk is not an app name: report it, never hand it to the shell (no OS error popup)
  if (path.isAbsolute(t) || /[\\/]/.test(t)) return { ok: false, error: `not found: ${abs}` };
  // 3) app name / executable -> launch detached with optional args.
  // The command string DOES go through a shell (`start` on Windows needs cmd.exe), so the app
  // name is allow-listed and always quoted: "notepad" and "C:\Program Files\x.exe" pass, while
  // "a & calc" / "$(rm -rf)" / "notepad;curl evil" never reach the shell as syntax.
  if (!OPEN_APP_NAME_RE.test(t)) {
    return { ok: false, error: `refusing to launch "${truncate(t, 60)}": an app name may not contain shell metacharacters` };
  }
  const badArg = (Array.isArray(args) ? args : []).find((a) => /["`$;&|\n\r]/.test(String(a ?? "")));
  if (badArg !== undefined) {
    return { ok: false, error: `refusing to pass argument "${truncate(String(badArg), 60)}": it contains a shell metacharacter` };
  }
  const safeArgs = (Array.isArray(args) ? args : []).slice(0, 8).map((a) => JSON.stringify(String(a)));
  const quoted = JSON.stringify(t);
  const cmd = process.platform === "win32"
    ? `start "" ${quoted}${safeArgs.length ? " " + safeArgs.join(" ") : ""}`
    : process.platform === "darwin"
      ? `open -a ${quoted}${safeArgs.length ? " --args " + safeArgs.join(" ") : ""}`
      : `${quoted}${safeArgs.length ? " " + safeArgs.join(" ") : ""}`;
  return execOpen(cmd, t, "app", execImpl, true);
}

function execOpen(cmd, opened, mode, execImpl = null, detachedNote = false) {
  return new Promise((resolve) => {
    const run = execImpl ?? exec;
    run(cmd, { windowsHide: false, timeout: 15000, encoding: "utf8" }, (err, stdout, stderr) => {
      // a genuinely missing target must NEVER report ok — the detachedNote only rescues
      // launchers (like `start`) that return instantly with no output on success
      const notFound = err && (
        err.code === "ENOENT" || err.code === 127 ||
        /not recognized|ENOENT|command not found|Cannot run program|cannot find the file/i.test(String(err.message ?? "") + String(stderr ?? ""))
      );
      if (notFound) {
        resolve({ ok: false, error: `could not launch "${opened}" — not found (tried: ${cmd})` });
        return;
      }
      resolve({ ok: !err || Boolean(stdout) || detachedNote, opened, mode, cmd, stdout: truncate(String(stdout ?? ""), 2000), stderr: truncate(String(stderr ?? ""), 500) });
    });
  });
}

/** Tool lookup + the list sent to models. */
function findTool(name) { return BUILTIN_TOOLS.find((t) => t.name === name) ?? null; }
function toolDefs({ excludeGroups = [], excludeNames = [] } = {}) {
  return BUILTIN_TOOLS.filter((t) => !excludeGroups.includes(t.group) && !excludeNames.includes(t.name)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

/** Return true when a shell command targets destructive operations (always requires approval). */
function isDestructiveCommand(command) {
  const c = String(command ?? "");
  if (!c.trim()) return false;
  // Protected KetCode appdata directory
  if (/%APPDATA%[\\/]+KetCode|AppData[\\/]+Roaming[\\/]+KetCode/i.test(c)) return true;
  // System-level destructive commands (Windows / PowerShell / DB)
  if (/\b(?:format\s+|format\.com|diskpart|shutdown|reg\s+delete|Clear-Content|Format-Volume|Stop-Computer|Restart-Computer)\b/i.test(c)) return true;
  if (/\bDROP\s+(?:TABLE|DATABASE)\b/i.test(c)) return true;
  // Git destructive commands
  if (/\bgit\s+reset\s+--hard\b/i.test(c)) return true;
  if (/\bgit\s+clean\b[^;\n|&]*\s-(?:[a-z]*f[a-z]*)\b/i.test(c)) return true;
  if (/\bgit\s+push\b[^;\n|&]*(?:\s--force\b|\s-f\b)/i.test(c)) return true;
  // PowerShell Remove-Item and aliases (ri, rm, del, rd, rmdir, erase) with -Recurse/-r or -Force/-fo
  if (/\b(?:Remove-Item|ri|rm|del|rd|rmdir|erase)\b[^;\n|&]*(?:\s-(?:Recurse|r|Force|fo)\b)/i.test(c)) return true;
  // Windows CMD rmdir/rd /s, del/erase /f|/s|/q
  if (/\b(?:rmdir|rd)\b[^;\n|&]*\s\/s\b/i.test(c)) return true;
  if (/\b(?:del|erase)\b[^;\n|&]*\s\/(?:f|s|q)\b/i.test(c)) return true;
  // Unix rm with -r / -rf / -fr
  if (/\brm\b[^;\n|&]*\s-[a-z]*r[a-z]*\b/i.test(c)) return true;
  return false;
}

/** Return true when a tool call requires explicit approval even in Auto / Full Access mode. */
function isDestructiveToolCall(tool, args, ctx) {
  if (!tool) return false;
  if (tool.name === "run_command") return isDestructiveCommand(args?.command, ctx?.projectDir);
  if (tool.name === "power_schedule" || tool.name === "clean_laptop") return true;
  return false;
}

/** Build a bounded (<= 10,000 chars) code-aware escalation packet for frontier web_consult. */
function buildCodePacket(workspaceDir, { question, files = [], error_trace = "", consult_mode = "debug" } = {}) {
  const MAX_PACKET = 10000;
  const MAX_TRACE = 2000;
  const mode = ["architect", "debug", "review"].includes(consult_mode) ? consult_mode : "debug";
  const parts = [
    `MODE: ${mode.toUpperCase()}`,
    `QUESTION: ${String(question ?? "").trim()}`,
  ];
  if (error_trace) {
    const trace = String(error_trace).slice(0, MAX_TRACE);
    parts.push(`ERROR_TRACE:\n${trace}`);
  }
  const fileBlocks = [];
  if (Array.isArray(files) && files.length > 0) {
    if (!workspaceDir) throw new Error("workspaceDir is required when files are provided");
    for (const f of files) {
      if (!f || !f.path) continue;
      const abs = resolveInProject(workspaceDir, f.path);
      const normWs = path.resolve(workspaceDir).toLowerCase();
      const normAbs = path.resolve(abs).toLowerCase();
      if (!normAbs.startsWith(normWs + path.sep) && normAbs !== normWs) {
        throw new Error(`Path escapes workspace: ${f.path}`);
      }
      if (!fs.existsSync(abs)) {
        fileBlocks.push(`FILE: ${f.path} (not found)`);
        continue;
      }
      const rawLines = fs.readFileSync(abs, "utf8").split(/\r?\n/);
      const start = Math.max(1, Number(f.startLine) || 1);
      const end = Math.min(rawLines.length, Number(f.endLine) || Math.min(rawLines.length, start + 119));
      const numbered = [];
      for (let i = start; i <= end; i++) {
        numbered.push(`L${i}: ${rawLines[i - 1]}`);
      }
      fileBlocks.push(`FILE: ${f.path} (L${start}-L${end})\n${numbered.join("\n")}`);
    }
  }
  const footer = "Respond concisely with: (1) root cause / plan, (2) exact file + line-level changes, (3) verification command. No fluff.";
  let packet = parts.join("\n\n");
  if (fileBlocks.length > 0) {
    const joinedFiles = fileBlocks.join("\n\n");
    const budgetForFiles = Math.max(0, MAX_PACKET - packet.length - footer.length - 4);
    const slicedFiles = joinedFiles.length > budgetForFiles
      ? joinedFiles.slice(0, Math.max(0, budgetForFiles - 16)) + "\n... [truncated]"
      : joinedFiles;
    packet += `\n\n${slicedFiles}`;
  }
  packet += `\n\n${footer}`;
  return packet.length > MAX_PACKET ? packet.slice(0, MAX_PACKET) : packet;
}

module.exports = { BUILTIN_TOOLS, findTool, toolDefs, WEB_STREAM, streamOnChunk, Memory, resolveInProject, assertSafe, walk, IGNORED_DIRS, openTarget, detectNamedService, isDestructiveCommand, isDestructiveToolCall, buildCodePacket, capToolOutput, formatReadSlice, readFileTool, READ_DEFAULT_CHAR_CAP };
