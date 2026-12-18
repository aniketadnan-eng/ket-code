// KetCode V5.14 — web code generation: privacy gate, prompt build, reply parsing, staging,
// local gates and the diff/apply card data. Pure Node (injectable gate runner) so every
// part is unit-testable with temp dirs only.
//
// Token rule (the whole point): the generated CODE never enters the paid model's context.
// The tool result carries only file paths, line counts, gate results and the first 20
// lines of a failure. The user reviews the files in a diff card and applies them; the
// existing per-turn git checkpoint powers "Undo last task".
const fs = require("node:fs");
const path = require("node:path");
const { exec } = require("node:child_process");
const { readJson, writeJsonAtomic, writeAtomic, lineDiff, diffStats } = require("./util.cjs");
// V5.14.2: code prompts go out wrapped in the crafted, polite, human frame. Kept lazy:
// webprompt requires this module for scrubSecrets, so a top-level require is circular.
const webprompt = () => require("./webprompt.cjs");

const MAX_INCLUDED_LINES = 200;   // per file sent to a web service
const PROMPT_BUDGET = 30000;      // chars, spec + included files
const MAX_FIX_ROUNDS = 3;         // error-digest resends to the SAME service

// ---- privacy gate --------------------------------------------------------------
const DENY = [
  { re: /(^|\/)\.env/i, reason: "environment file (.env)" },
  { re: /\.(pem|key)$/i, reason: "key material (*.pem / *.key)" },
  { re: /keystore/i, reason: "keystore file" },
  { re: /(^|\/)node_modules\//i, reason: "node_modules" },
];
/** Blocks .env*, *.pem/*.key, keystores, node_modules and the app's own data dir. */
function privacyGate(absPath, rel) {
  const p = String(rel ?? absPath ?? "").replace(/\\/g, "/");
  for (const d of DENY) if (d.re.test(p)) return { ok: false, reason: d.reason };
  if (absPath && process.env.LOCALAPPDATA) {
    const dataRoot = path.join(process.env.LOCALAPPDATA, "KetCode");
    try {
      if (path.resolve(absPath).toLowerCase().startsWith(dataRoot.toLowerCase() + path.sep)) return { ok: false, reason: "KetCode data folder" };
    } catch { /* weird path shapes simply pass on */ }
  }
  return { ok: true };
}

/** Replaces API keys (sk-…, freellmapi-…), bearer tokens, private keys and obvious
 *  key/password literals with <REDACTED>. Over-redaction is the safe direction. */
function scrubSecrets(text) {
  let s = String(text ?? "");
  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "<REDACTED PRIVATE KEY>");
  s = s.replace(/\b(sk|freellmapi)-[A-Za-z0-9_-]{8,}\b/g, (m) => `${m.slice(0, m.indexOf("-") + 1)}<REDACTED>`);
  s = s.replace(/\b(bearer\s+)[A-Za-z0-9._-]{8,}/gi, "$1<REDACTED>");
  s = s.replace(/\b(api[_-]?key|apikey|token|secret|password)["']?\s*[:=]\s*["'][A-Za-z0-9._-]{8,}["']/gi, "$1<REDACTED>");
  return s;
}

// ---- prompt --------------------------------------------------------------------
function buildPrompt({ spec, language, sources = [], outputPaths = [] }) {
  const kept = sources.slice();
  let lines = [
    "You are a code generator. Your reply is parsed by a program and saved to disk.",
    `LANGUAGE: ${language || "infer from the file paths"}`,
    "",
    "TASK SPEC:",
    String(spec ?? "").trim(),
  ];
  if (outputPaths.length) lines.push("", "OUTPUT FILES (use these exact paths):", outputPaths.join(", "));
  else lines.push("", "Choose sensible output file paths for the project.");
  const withSources = () => {
    const out = lines.slice();
    if (kept.length) {
      out.push("", "EXISTING PROJECT FILES (context only — match their interfaces and style):");
      for (const s of kept) out.push(`--- ${s.rel} ---`, s.text);
    }
    out.push(
      "", "RULES:",
      "- Return EVERY file as a separate fenced code block.",
      "- The FIRST line inside each block must be a comment with the file path, e.g. `# app.py` or `// src/app.js`.",
      "- Python tests: use unittest only. JavaScript/TypeScript tests: use node:test only. No other frameworks, no new dependencies.",
      "- Complete, runnable code. No placeholders, no TODOs, no truncation.",
      "- End with a one-line summary. Nothing else outside the code blocks.",
    );
    return out.join("\n");
  };
  let prompt = withSources();
  while (prompt.length > PROMPT_BUDGET && kept.length) {
    const dropped = kept.pop();
    lines.push(`(context file omitted to fit the prompt budget: ${dropped.rel})`);
    prompt = withSources();
  }
  return prompt;
}
function fixPrompt(original, digest) {
  return `${original}\n\nYOUR PREVIOUS ATTEMPT FAILED LOCAL VERIFICATION. Fix ONLY the errors below and return the corrected FULL files again, same format (fenced blocks, first line = path comment).\n\nERROR DIGEST:\n${digest}`;
}

// ---- reply parsing ---------------------------------------------------------------
const CODE_EXTS = new Set(["py", "js", "cjs", "mjs", "ts", "tsx", "jsx", "json", "html", "css", "java", "c", "cpp", "h", "hpp", "cs", "rs", "go", "sh", "bash", "bat", "cmd", "ps1", "sql", "toml", "yml", "yaml", "xml", "md", "txt", "ini", "cfg", "rb", "php", "swift", "kt"]);
const PATH_RE = /^[\w./\\-]+\.[A-Za-z0-9]{1,6}$/;

/** "  // src/app.js" / "# app.py" / "/* x.js *​/" -> "src/app.js", or null. */
function headPath(line) {
  let s = String(line ?? "").trim();
  if (!s || s.length > 200) return null;
  s = s.replace(/^\/\*+\s*/, "").replace(/\s*\*+\/$/, "").trim();
  s = s.replace(/^(?:\/\/|#|--|;|<!--)\s*/, "").trim();
  s = s.replace(/^(?:file|path|filename)\s*[:=]?\s*/i, "").trim();
  s = s.replace(/[`*"']/g, "").trim();
  if (!PATH_RE.test(s)) return null;
  const ext = s.split(".").pop().toLowerCase();
  if (!CODE_EXTS.has(ext)) return null;
  return s.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Parses fenced blocks (or comment-headed sections when the site renders fences away). */
function parseGeneratedFiles(text, { outputPaths = [] } = {}) {
  const src = String(text ?? "");
  const files = [];
  const pushBlock = (block, fenceInfo = "") => {
    const lines = String(block).replace(/\r\n?/g, "\n").split("\n");
    let i = 0;
    while (i < lines.length && !lines[i].trim()) i += 1;
    if (i >= lines.length) return;
    const p = headPath(lines[i]) || headPath(fenceInfo);
    if (!p) return;
    const content = lines.slice(i + 1).join("\n").replace(/\s+$/, "");
    if (!content.trim()) return;
    files.push({ path: p, content: content + "\n" });
  };
  for (const m of src.matchAll(/```([^\n`]*)\n([\s\S]*?)```/g)) pushBlock(m[2], m[1]);
  if (!files.length) {
    // rendered markdown drops the fences: fall back to exact "comment: path" section headers
    let cur = null;
    for (const line of src.split(/\r?\n/)) {
      const p = headPath(line);
      if (p) { if (cur) files.push(cur); cur = { path: p, content: "" }; continue; }
      if (cur) cur.content += line + "\n";
    }
    if (cur) files.push(cur);
    for (const f of files) f.content = f.content.replace(/^\n+/, "").replace(/\s+$/, "") + "\n";
  }
  const byPath = new Map();
  for (const f of files) byPath.set(f.path, f); // later blocks win (fix rounds echo old+new)
  return [...byPath.values()].map((f) => ({ path: f.path, content: f.content, lines: f.content.split("\n").length }));
}

// ---- staging ---------------------------------------------------------------------
function stagingRoot(dataDir) { return path.join(String(dataDir ?? ""), "webgen"); }
function createStaging(dataDir, { now = Date.now } = {}) {
  const id = `job-${now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const dir = path.join(stagingRoot(dataDir), id);
  fs.mkdirSync(path.join(dir, "files"), { recursive: true });
  return { id, dir, filesDir: path.join(dir, "files") };
}
/** Joins rel under root and refuses to escape it (generated paths are untrusted). */
function safeJoin(root, rel) {
  const p = path.normalize(path.join(root, rel));
  const r = path.normalize(root);
  if (p !== r && !p.startsWith(r + path.sep)) throw new Error(`Refusing path outside the staging folder: ${rel}`);
  return p;
}

// ---- local gates -------------------------------------------------------------------
function gateCommands({ language, files, cwd }) {
  const rels = files.map((f) => f.path);
  const q = (s) => `"${s}"`;
  const cmds = [];
  const pyFiles = rels.filter((r) => r.endsWith(".py"));
  const jsFiles = rels.filter((r) => /\.(js|cjs|mjs)$/.test(r));
  if (pyFiles.length) {
    cmds.push({ name: "syntax", cmd: `python -m py_compile ${pyFiles.map(q).join(" ")}` });
    // unittest is stdlib: discovery imports each module, so the app itself must be importable
    cmds.push({ name: "tests", cmd: "python -m unittest discover -s . -t . -p \"*.py\"" });
  } else if (jsFiles.length) {
    cmds.push({ name: "syntax", cmd: jsFiles.map((f) => `node --check ${q(f)}`).join(" && ") });
    // node --test picks up *.test.js / *.spec.js itself and exits 0 when there are none
    cmds.push({ name: "tests", cmd: "node --test" });
  } else if (/\b(bash|sh|shell)\b/i.test(String(language ?? ""))) {
    const sh = rels.filter((r) => /\.sh$/.test(r));
    if (sh.length) cmds.push({ name: "syntax", cmd: sh.map((f) => `bash -n ${q(f)}`).join(" && ") });
  }
  return cmds;
}

function runGate(cmd, { cwd, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    exec(cmd, { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 2_000_000, encoding: "utf8" }, (err, stdout, stderr) => {
      const missing = err && /ENOENT|not recognized|command not found|Cannot run program/i.test(String(err.message ?? ""));
      resolve({
        ok: missing ? true : !err,
        skipped: Boolean(missing),
        note: missing ? "runner not on PATH — gate skipped" : undefined,
        exit: err ? (err.code ?? 1) : 0,
        out: String(stdout ?? ""),
        errOut: String(stderr ?? ""),
      });
    });
  });
}

/** Short error digest for the web service: max 40 lines, tail-biased. */
function errorDigest(gate) {
  const raw = `${gate.errOut ?? ""}\n${gate.out ?? ""}`.trim();
  const lines = raw ? raw.split(/\r?\n/).filter((l) => l.trim()) : [];
  return lines.slice(-40).join("\n").slice(0, 4000) || "(no output)";
}

// ---- the generate loop ------------------------------------------------------------
/**
 * Sends one self-contained prompt via the pool, parses the fenced files into a staging
 * dir, runs the local gates and resends a digest to the SAME service up to MAX_FIX_ROUNDS
 * times. The returned object NEVER contains the generated code — only paths, line counts,
 * gate results and failureHead (first 20 lines).
 */
async function generate({ spec, language, files, outputPaths, mentioned = [], projectDir, dataDir, pool, serviceId, maxFixRounds = MAX_FIX_ROUNDS, execGate = runGate, now = Date.now } = {}) {
  if (!pool) return { ok: false, error: "Web pool unavailable in this build." };
  if (!spec || !String(spec).trim()) return { ok: false, error: "spec is required — describe exactly what to build." };

  // privacy gate: only explicit files + @-mentioned files, capped, scrubbed
  const sources = [];
  const skipped = [];
  const seen = new Set();
  const addSource = (rel, text) => {
    const g = privacyGate("", rel);
    if (!g.ok) { skipped.push(`${rel} (${g.reason})`); return; }
    if (seen.has(rel)) return;
    seen.add(rel);
    const ls = String(text ?? "").split("\n");
    if (ls.length > MAX_INCLUDED_LINES) { ls.length = MAX_INCLUDED_LINES; ls.push("… (truncated at 200 lines)"); }
    sources.push({ rel, text: scrubSecrets(ls.join("\n")) });
  };
  for (const rel of files ?? []) {
    let abs;
    try { abs = path.isAbsolute(rel) ? rel : path.resolve(projectDir ?? process.cwd(), rel); } catch { skipped.push(`${rel} (unusable path)`); continue; }
    let text;
    try { text = fs.readFileSync(abs, "utf8"); } catch { skipped.push(`${rel} (not readable)`); continue; }
    addSource(String(rel).replace(/\\/g, "/"), text);
  }
  for (const m of mentioned ?? []) addSource(m.rel, m.text);

  const prompt0 = webprompt().craftCodePrompt({ spec, language, sources, outputPaths: outputPaths ?? [] });
  const st = createStaging(dataDir, { now });
  fs.writeFileSync(path.join(st.dir, "sent-round-1.txt"), prompt0, "utf8");

  let prompt = prompt0;
  let usedServiceId = serviceId ?? null;
  let lastWritten = [];
  let gatesLog = [];
  let lastDigest = "";
  let serviceName = null;

  for (let round = 1; ; round += 1) {
    const r = await pool.askCode(prompt, { prefer: usedServiceId ?? serviceId ?? undefined, visible: true });
    if (round > 1) { try { fs.writeFileSync(path.join(st.dir, `sent-round-${round}.txt`), prompt, "utf8"); } catch { /* best effort */ } }
    if (!r.ok) {
      return {
        ok: false, service: r.service ?? serviceName, stagingDir: st.dir, rounds: round - 1, files: lastWritten, gates: gatesLog,
        skippedFiles: skipped, needsLogin: r.needsLogin === true, captcha: r.captcha === true, noService: r.noService === true,
        error: r.reason, cooldownNote: r.cooldownNote ?? null,
        hint: r.noService || r.needsLogin || r.captcha
          ? "Tell the user to enable / sign in to a web service (Settings → Models → Web services), or write the code yourself."
          : "The web service could not generate it — write the code yourself with write_file.",
      };
    }
    usedServiceId = r.serviceId ?? usedServiceId;
    serviceName = r.service ?? serviceName;

    const parsed = parseGeneratedFiles(r.answer, { outputPaths });
    if (!parsed.length) {
      lastDigest = "Your reply contained no code blocks that could be parsed. Reply again with EVERY file as a fenced code block whose first line is a path comment.";
      if (round > maxFixRounds) break;
      prompt = webprompt().craftFixPrompt(prompt0, lastDigest);
      continue;
    }

    lastWritten = [];
    for (const f of parsed) {
      let abs;
      try { abs = safeJoin(st.filesDir, f.path); } catch { skipped.push(`${f.path} (path rejected)`); continue; }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.content, "utf8");
      lastWritten.push({ path: f.path, lines: f.lines, isNew: projectDir ? !fs.existsSync(path.join(projectDir, f.path)) : true });
    }
    writeMeta(st.dir, { id: st.id, createdAt: now(), projectDir: projectDir ?? "", service: serviceName, rounds: round, files: lastWritten });

    const cmds = gateCommands({ language, files: lastWritten });
    gatesLog = [];
    let failed = null;
    for (const c of cmds) {
      const g = await execGate(c.cmd, { cwd: st.filesDir });
      gatesLog.push({ name: c.name, ok: g.ok === true, skipped: g.skipped === true, note: g.note ?? "", exit: g.exit ?? 0 });
      if (!g.ok && !failed) failed = g;
    }
    if (!failed) {
      return {
        ok: true, service: serviceName, serviceId: usedServiceId, stagingDir: st.dir, files: lastWritten, gates: gatesLog,
        rounds: round, sentChars: prompt0.length, sentLines: prompt0.split("\n").length,
        skippedFiles: skipped, applied: false, cooldownNote: r.cooldownNote ?? null,
        note: `${lastWritten.length} file${lastWritten.length === 1 ? "" : "s"} staged — the user applies them from the diff card.`,
      };
    }
    lastDigest = errorDigest(failed);
    if (round > maxFixRounds) break;
    prompt = webprompt().craftFixPrompt(prompt0, lastDigest);
  }

  return {
    ok: false, service: serviceName, stagingDir: st.dir, rounds: maxFixRounds + 1, files: lastWritten, gates: gatesLog,
    skippedFiles: skipped, failureHead: lastDigest.split("\n").slice(0, 20).join("\n"),
    error: `Local gates failed after ${maxFixRounds + 1} round(s).`,
    hint: "The web service could not make the code pass the local gates — write the code yourself with write_file now.",
  };
}

function writeMeta(stagingDir, meta) { try { writeJsonAtomic(path.join(stagingDir, "meta.json"), meta); } catch { /* best effort */ } }
function readMeta(stagingDir) { return readJson(path.join(String(stagingDir), "meta.json"), null); }

// ---- diff / apply / discard / sent log (renderer card, via IPC) ----------------------
function diffStaged(stagingDir, projectDir) {
  const meta = readMeta(stagingDir);
  if (!meta || !Array.isArray(meta.files)) return { ok: false, error: "Staging metadata missing." };
  const proj = projectDir || meta.projectDir;
  const files = [];
  for (const f of meta.files) {
    let stagedAbs;
    try { stagedAbs = safeJoin(path.join(String(stagingDir), "files"), f.path); } catch { continue; }
    let stagedText;
    try { stagedText = fs.readFileSync(stagedAbs, "utf8"); } catch { continue; }
    const dest = path.join(proj, f.path);
    if (fs.existsSync(dest)) {
      const ops = lineDiff(fs.readFileSync(dest, "utf8"), stagedText);
      const s = diffStats(ops);
      files.push({ path: f.path, isNew: false, add: s.add, del: s.del, preview: ops.slice(0, 240).map((o) => `${o.type === "add" ? "+" : o.type === "del" ? "-" : " "} ${o.text}`) });
    } else {
      files.push({ path: f.path, isNew: true, add: stagedText.split("\n").length, del: 0, preview: stagedText.split("\n").slice(0, 240).map((l) => `+ ${l}`) });
    }
  }
  return { ok: true, files };
}

function applyStaged(stagingDir, projectDir) {
  const meta = readMeta(stagingDir);
  if (!meta || !Array.isArray(meta.files)) return { ok: false, error: "Staging metadata missing." };
  const proj = projectDir || meta.projectDir;
  if (!proj) return { ok: false, error: "No project folder to apply into." };
  const applied = [];
  for (const f of meta.files) {
    let srcAbs, dest;
    try { srcAbs = safeJoin(path.join(String(stagingDir), "files"), f.path); dest = safeJoin(proj, f.path); } catch { continue; }
    if (!fs.existsSync(srcAbs)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // temp+rename so an interrupted apply never leaves a truncated file in the user's project
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.copyFileSync(srcAbs, tmp);
    fs.renameSync(tmp, dest);
    applied.push(f.path);
  }
  writeMeta(stagingDir, { ...meta, applied: true, appliedAt: Date.now() });
  return { ok: true, applied, count: applied.length };
}

function discardStaged(stagingDir, dataDir) {
  const root = path.normalize(stagingRoot(dataDir));
  const p = path.normalize(String(stagingDir ?? ""));
  if (p !== root && !p.startsWith(root + path.sep)) return { ok: false, error: "Not a staging folder." };
  fs.rmSync(p, { recursive: true, force: true });
  return { ok: true };
}

function sentText(stagingDir, round = 1) {
  try { return { ok: true, text: fs.readFileSync(path.join(String(stagingDir), `sent-round-${Math.max(1, Math.round(round))}.txt`), "utf8") }; }
  catch { return { ok: false, error: "No send log for this job." }; }
}

// ---- web images (web_image side channel: file + in-memory id, never the model context) ----
const IMAGES = new Map();
function rememberImage(dataUrl) {
  const id = `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  IMAGES.set(id, dataUrl);
  if (IMAGES.size > 24) IMAGES.delete(IMAGES.keys().next().value);
  return id;
}
function getImage(id) { return IMAGES.get(id) ?? null; }

function saveImage(dataUrl, { projectDir, dataDir } = {}) {
  const m = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,(.+)$/i.exec(String(dataUrl ?? ""));
  if (!m) return { ok: false, error: "Not a valid image data URL." };
  const ext = /png/i.test(m[1]) ? "png" : /webp/i.test(m[1]) ? "webp" : /gif/i.test(m[1]) ? "gif" : "jpg";
  const buf = Buffer.from(m[2], "base64");
  const name = `web-${Date.now().toString(36)}.${ext}`;
  const targets = [];
  if (projectDir) targets.push(path.join(projectDir, "assets"));
  if (dataDir) targets.push(path.join(dataDir, "assets"));
  for (const dir of targets) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, name);
      writeAtomic(file, buf);
      return { ok: true, file, rel: path.relative(projectDir ?? path.dirname(file), file).replace(/\\/g, "/") };
    } catch { /* try the next target */ }
  }
  return { ok: false, error: "Could not save the image (no writable assets folder)." };
}

module.exports = {
  privacyGate, scrubSecrets, buildPrompt, fixPrompt, parseGeneratedFiles, headPath,
  stagingRoot, createStaging, safeJoin, gateCommands, runGate, errorDigest, generate,
  diffStaged, applyStaged, discardStaged, sentText, readMeta, saveImage, rememberImage, getImage,
  MAX_INCLUDED_LINES, MAX_FIX_ROUNDS,
};
