// KetCode — Hermes-style learning loop.
// Recalls concise lessons from past runs (project + home) and captures new ones when the
// agent makes a recoverable mistake. Everything is local, capped, and de-duplicated — no
// telemetry, no network. Small/weak models benefit the most: the recalled lessons steer
// them away from the mistakes they (or a previous run) already made.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { readJson, writeJsonAtomic } = require("./util.cjs");

const MAX_ENTRIES = 200;
const MIN_LEN = 12;
const MAX_LEN = 400;

// Only these fixed guard lessons may be stored or recalled. A project file (.ket/learnings.json)
// is untrusted input, so arbitrary text from it must never reach the system prompt.
const LESSON_TEMPLATES = Object.freeze({
  A: "Before saying you created, edited, wrote, or saved a file, actually call write_file or edit_file and confirm it returned ok.",
  B: "Only report that tests or a build passed after run_command returns exit code 0; do not claim a command succeeded otherwise.",
  C: "Run the actual read/search/test/subagent tool calls before reporting code-audit findings; never claim results you did not observe.",
  TRUTH_TEST: "Re-run the test command after your last edit and confirm exit code 0 before saying tests passed.",
  TRUTH_WEB_CONSULT: "When the user asks for web_consult, call the web_consult tool before answering.",
  TRUTH_READ: "Call read_file on each file before claiming you read all of them; state exactly which files you read.",
  default: "Confirm every claim with a real tool result before stating it.",
});
const KNOWN_LESSONS = new Set(Object.values(LESSON_TEMPLATES).map((t) => t.toLowerCase()));

function lessonForGuard(guard) {
  return LESSON_TEMPLATES[guard] || LESSON_TEMPLATES.default;
}

function isKnownLesson(text) {
  return KNOWN_LESSONS.has(String(text || "").trim().toLowerCase());
}

function projFile(projectDir) {
  return projectDir ? path.join(String(projectDir), ".ket", "learnings.json") : null;
}
function homeFile(homeDir) {
  return path.join(homeDir || os.homedir(), ".ketcode", "learnings.json");
}
function readStore(file) {
  try { const a = readJson(file, []); return Array.isArray(a) ? a : []; } catch { return []; }
}
function norm(text) {
  return String(text || "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80);
}

/** Most-recent lessons from both stores, de-duplicated, capped for prompt size. Never throws. */
function loadLearnings({ projectDir = "", homeDir = "" } = {}) {
  try {
    const stores = [readStore(projFile(projectDir)), readStore(homeFile(homeDir))];
    const out = [];
    const seen = new Set();
    for (const arr of stores) {
      for (const it of arr) {
        if (!it || !it.text) continue;
        if (!isKnownLesson(it.text)) continue;
        const k = norm(it.text);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(it);
      }
    }
    return out.slice(-50); // most recent, then the caller slices further
  } catch {
    return [];
  }
}

/**
 * Persist one lesson. Project-specific lessons go to <project>/.ket/learnings.json; when there
 * is no project dir they fall back to the home store. De-duplicated by normalized text so repeated
 * mistakes do not flood the file. Returns the stored entry or null.
 */
function capture({ projectDir = "", homeDir = "", text = "", tag = "" } = {}) {
  const t = String(text || "").trim();
  if (t.length < MIN_LEN || t.length > MAX_LEN) return null;
  if (!isKnownLesson(t)) return null;
  const entry = { text: t.slice(0, MAX_LEN), tag: String(tag || "").slice(0, 24), at: Date.now() };
  const f = projFile(projectDir) || homeFile(homeDir);
  if (!f) return null;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const arr = readStore(f);
    const n = norm(t);
    if (arr.some((x) => norm(x.text) === n)) return null; // already learned
    arr.push(entry);
    while (arr.length > MAX_ENTRIES) arr.shift();
    writeJsonAtomic(f, arr);
    return entry;
  } catch {
    return null;
  }
}

module.exports = { loadLearnings, capture, isKnownLesson, lessonForGuard, LESSON_TEMPLATES, MAX_ENTRIES };
