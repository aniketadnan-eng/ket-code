"use strict";

/**
 * Ket memory (Engine v2), adapted from Hermes:
 * - per-chat running summary (short, updated in the background, loaded on reopen)
 * - shared profile file
 * - searchable chat archive
 * - safety rules for what may be stored
 */

const fs = require("node:fs");
const path = require("node:path");
const { maybeSummarize } = require("../summarize.cjs");

const CHAT_SUMMARY_PREFIX =
  "[Summary of the earlier part of this conversation - the newest messages follow in full]\n";

const PROFILE_CAP = 2000;
const PROFILE_FILE = "memory-profile.md";
const PROFILE_HEADER = "# Ket profile\n";

/** System message carrying the running chat summary. Pinned so compaction keeps it. */
function summaryMessage(summary) {
  const s = String(summary ?? "").trim();
  if (!s) return null;
  const text = CHAT_SUMMARY_PREFIX + s;
  return { role: "system", content: text, text, pinned: true, memory: "chat_summary" };
}

/**
 * Append the chat summary to a history list (once).
 * Placed at the END of the loaded window so the earlier prompt prefix stays stable
 * for the KV cache and a refreshed summary only invalidates the tail.
 */
function withSummary(history, summary) {
  const list = Array.isArray(history) ? history : [];
  const msg = summaryMessage(summary);
  if (!msg) return list;
  if (list.some((m) => m && m.role === "system" && String(m.text ?? m.content ?? "").startsWith("[Summary of the earlier part"))) {
    return list;
  }
  return [...list, msg];
}

/** Reopen: summary + recent messages, not the whole chat. */
function buildHistoryFromSessionWithSummary(
  sessionMsgs,
  { summary = "", includeToolMessages = true, keepRecent = 24, maxResultChars, maxTurnChars } = {}
) {
  const { buildHistoryFromSession } = require("./history.cjs");
  const recent = buildHistoryFromSession(sessionMsgs, { includeToolMessages, keepRecent, maxResultChars, maxTurnChars });
  return withSummary(recent, summary);
}

/**
 * Start a background summary update. Returns the promise; callers do not await it
 * so a turn reply is never delayed by summary generation.
 */
function updateChatSummaryInBackground({
  sessionId,
  session = null,
  getSession = null,
  entry,
  store,
  providers = null,
  onResult = null,
} = {}) {
  const p = (async () => {
    const currentSession = session ?? (typeof getSession === "function" ? getSession() : null);
    return maybeSummarize({
      sessionId,
      session: currentSession,
      entry,
      store,
      providers: providers || require("../providers.cjs"),
    });
  })().catch((err) => ({ ok: false, reason: String(err?.message ?? err).slice(0, 200) }));
  if (typeof onResult === "function") {
    p.then(onResult).catch(() => {});
  }
  return p;
}

// ---- safety rules: no secrets, no file contents, ask before sensitive personal facts ----
const SECRET_PATTERNS = [
  /\b(?:sk-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/,
  /\b(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|access[_-]?key|private[_-]?key)\b\s*(?:is|=|:)\s*\S+/i,
  /(?:^|\n)\s*[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD)[A-Z0-9_]*\s*=\s*\S+/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._-]{10,}/i,
];

const SENSITIVE_PATTERNS = [
  /\b(?:diabetes|cancer|hiv|depression|anxiety|adhd|autism|medication|diagnos(?:is|ed)|illness|therapy|therapist|mental health|pregnan(?:t|cy))\b/i,
  /\b(?:salary|income|bank account|credit card|debit card|net worth|debt|loan|iban|routing number|tax return)\b/i,
  /\b(?:aadhaar|pan number|passport number|ssn|social security|national id|driver'?s license)\b/i,
  /\b(?:home address|street address|lives at|phone number)\b/i,
  /\b\d{4}[ -]\d{4}[ -]\d{4}[ -]?\d{4}\b/,
  /\b\d{3}-\d{2}-\d{4}\b/,
];

function detectSecret(text) {
  const s = String(text ?? "");
  return SECRET_PATTERNS.some((re) => re.test(s));
}

function detectFileContents(text) {
  const s = String(text ?? "");
  if (/^(?:diff --git |@@ |--- a\/|\+\+\+ b\/)/m.test(s)) return true;
  const nonEmptyLines = s.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length >= 2 && /(^|\n)\s*(?:import |from \S+ import |function |const |let |class |def |#include|<!DOCTYPE|<html|public class|package )/m.test(s)) return true;
  if (nonEmptyLines.length >= 2 && (s.match(/[{};]/g) || []).length >= 2) return true;
  if (/\b(?:file contents?|contents of (?:the )?file|full file|source code of)\b/i.test(s)) return true;
  if (/^[A-Za-z0-9+/=]{400,}$/.test(s.trim())) return true;
  return false;
}

function validateMemoryContent(text) {
  if (detectSecret(text)) {
    return { ok: false, code: "forbidden", error: "Never store keys, passwords, tokens or secrets in memory." };
  }
  if (detectFileContents(text)) {
    return { ok: false, code: "forbidden", error: "Never store file contents in memory." };
  }
  return { ok: true };
}

function detectSensitivePersonal(text) {
  const s = String(text ?? "");
  return SENSITIVE_PATTERNS.some((re) => re.test(s));
}

function sensitiveConfirmation(entry) {
  return {
    ok: false,
    code: "sensitive",
    needsConfirmation: true,
    error: "This looks like sensitive personal information. Ask the user before saving it.",
    question: `Do you want me to save this sensitive personal note? "${normalizeEntryText(entry).slice(0, 160)}"`,
  };
}

// ---- shared profile (one file for Ket Code, Study, Routine and Talk) ----
function profilePath({ dataDir, file } = {}) {
  if (file) return String(file);
  if (!dataDir) return null;
  return path.join(String(dataDir), PROFILE_FILE);
}

function normalizeEntryText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function parseProfile(text) {
  const entries = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) continue;
    const entry = normalizeEntryText(line.replace(/^[-*]\s+/, ""));
    if (entry) entries.push(entry);
  }
  return entries;
}

function formatProfile(entries) {
  const list = Array.isArray(entries) ? entries.filter((e) => normalizeEntryText(e)) : [];
  if (!list.length) return "";
  return PROFILE_HEADER + list.map((e) => `- ${normalizeEntryText(e)}`).join("\n") + "\n";
}

function dedupeEntries(entries) {
  const out = [];
  const seen = [];
  for (const raw of entries || []) {
    const e = normalizeEntryText(raw);
    if (!e) continue;
    const lower = e.toLowerCase();
    const matchIdx = seen.findIndex((s) => s === lower || s.includes(lower) || lower.includes(s));
    if (matchIdx >= 0) {
      // Keep the longer, more specific entry instead of dropping it.
      if (lower.length > seen[matchIdx].length) {
        seen[matchIdx] = lower;
        out[matchIdx] = e;
      }
      continue;
    }
    seen.push(lower);
    out.push(e);
  }
  return out;
}

function mergePair(a, b) {
  const wordsA = a.split(" ");
  const wordsB = b.split(" ");
  let i = 0;
  while (i < wordsA.length && i < wordsB.length && wordsA[i].toLowerCase() === wordsB[i].toLowerCase()) i += 1;
  const prefix = wordsA.slice(0, i).join(" ");
  const restA = wordsA.slice(i).join(" ");
  const restB = wordsB.slice(i).join(" ");
  if (prefix.length >= 4) {
    return restA && restB ? `${prefix}: ${restA}; ${restB}` : restA ? `${prefix}: ${restA}` : `${prefix}: ${restB}`;
  }
  return `${a}; ${b}`;
}

/** Merge entries until the profile fits the cap; the newest entry is always kept intact. */
function mergeEntries(entries, cap = PROFILE_CAP) {
  const list0 = dedupeEntries(entries);
  if (list0.length <= 1) {
    let entry = list0[0] || "";
    while (formatProfile(entry ? [entry] : []).length > cap && entry.length > 1) entry = entry.slice(0, -1);
    if (entry !== (list0[0] || "")) entry = entry.trimEnd() + "…";
    const out = entry ? [entry] : [];
    return { entries: out, text: formatProfile(out), merged: out[0] !== list0[0] };
  }
  const newest = list0[list0.length - 1];
  let body = list0.slice(0, -1);
  let merged = false;
  const all = () => [...body, newest];
  while (formatProfile(all()).length > cap && body.length > 1) {
    // Merge the two most similar adjacent entries (longest shared word prefix).
    let bestIdx = 0;
    let bestShared = -1;
    for (let i = 0; i + 1 < body.length; i += 1) {
      const wa = body[i].toLowerCase().split(" ");
      const wb = body[i + 1].toLowerCase().split(" ");
      let k = 0;
      while (k < wa.length && k < wb.length && wa[k] === wb[k]) k += 1;
      if (k > bestShared) { bestShared = k; bestIdx = i; }
    }
    body.splice(bestIdx, 2, mergePair(body[bestIdx], body[bestIdx + 1]));
    merged = true;
  }
  // Still over cap: compact the oldest entries, keeping the newest intact.
  let guard = 0;
  while (formatProfile(all()).length > cap && body.length > 0 && guard < 200) {
    guard += 1;
    const overflow = formatProfile(all()).length - cap;
    if (body[0].length <= overflow + 12) {
      body.shift();
    } else {
      const keep = Math.max(8, body[0].length - overflow - 1);
      body[0] = body[0].slice(0, keep).trimEnd() + "…";
    }
    merged = true;
  }
  const out = all();
  return { entries: out, text: formatProfile(out), merged };
}

function readProfile({ dataDir, file } = {}) {
  const p = profilePath({ dataDir, file });
  let text = "";
  let exists = false;
  if (p) {
    try {
      if (fs.existsSync(p)) {
        text = fs.readFileSync(p, "utf8");
        exists = true;
      }
    } catch { /* treat unreadable profile as empty */ }
  }
  const entries = parseProfile(text);
  return { ok: true, path: p, exists, text, entries, count: entries.length, cap: PROFILE_CAP };
}

function writeProfileEntries(entries, { dataDir, file } = {}) {
  const p = profilePath({ dataDir, file });
  if (!p) return { ok: false, error: "No data folder for the profile file" };
  const text = formatProfile(entries);
  const tmp = `${p}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(tmp, text, "utf8");
    fs.renameSync(tmp, p);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    return { ok: false, error: `Could not save profile: ${err?.message ?? err}` };
  }
  const parsed = parseProfile(text);
  return { ok: true, path: p, text, entries: parsed, count: parsed.length, cap: PROFILE_CAP };
}

function addProfileEntry(entry, opts = {}) {
  const raw = String(entry ?? "");
  const safety = validateMemoryContent(raw);
  if (!safety.ok) return safety;
  const text = normalizeEntryText(raw);
  if (!text) return { ok: false, error: "Profile entry is empty" };
  if (detectSensitivePersonal(text) && opts.confirmSensitive !== true) return sensitiveConfirmation(text);
  const cap = Number(opts.cap) > 0 ? Number(opts.cap) : PROFILE_CAP;
  const current = parseProfile(readProfile(opts).text);
  const existingLower = current.map((e) => e.toLowerCase());
  if (existingLower.some((e) => e === text.toLowerCase())) {
    const r = writeProfileEntries(current, opts);
    return { ...r, duplicate: true, merged: false };
  }
  const next = [...current, text];
  const merged = mergeEntries(next, cap);
  const r = writeProfileEntries(merged.entries, opts);
  return { ...r, merged: merged.merged, cap };
}

function resolveEntryIndex(entries, indexOrMatch) {
  if (typeof indexOrMatch === "number" && Number.isInteger(indexOrMatch) && indexOrMatch >= 0 && indexOrMatch < entries.length) {
    return indexOrMatch;
  }
  const needle = String(indexOrMatch ?? "").trim().toLowerCase();
  if (!needle) return -1;
  if (/^\d+$/.test(needle)) {
    const idx = Number(needle);
    if (idx >= 0 && idx < entries.length) return idx;
  }
  return entries.findIndex((e) => e.toLowerCase().includes(needle));
}

function updateProfileEntry(indexOrMatch, newText, opts = {}) {
  const raw = String(newText ?? "");
  const safety = validateMemoryContent(raw);
  if (!safety.ok) return safety;
  const text = normalizeEntryText(raw);
  if (!text) return { ok: false, error: "Profile entry is empty" };
  if (detectSensitivePersonal(text) && opts.confirmSensitive !== true) return sensitiveConfirmation(text);
  const cap = Number(opts.cap) > 0 ? Number(opts.cap) : PROFILE_CAP;
  const current = parseProfile(readProfile(opts).text);
  const idx = resolveEntryIndex(current, indexOrMatch);
  if (idx < 0) return { ok: false, error: "Profile entry not found" };
  const next = dedupeEntries(current.map((e, i) => (i === idx ? text : e)));
  const merged = mergeEntries(next, cap);
  const r = writeProfileEntries(merged.entries, opts);
  return { ...r, merged: merged.merged, cap };
}

function deleteProfileEntry(indexOrMatch, opts = {}) {
  const current = parseProfile(readProfile(opts).text);
  const idx = resolveEntryIndex(current, indexOrMatch);
  if (idx < 0) return { ok: false, error: "Profile entry not found" };
  const next = current.filter((_, i) => i !== idx);
  return writeProfileEntries(next, opts);
}

function clearProfile(opts = {}) {
  return writeProfileEntries([], opts);
}

/** Direct user edit from the settings UI. Rejects text over the cap instead of cutting it silently. */
function setProfileText(text, opts = {}) {
  const cap = Number(opts.cap) > 0 ? Number(opts.cap) : PROFILE_CAP;
  const safety = validateMemoryContent(text);
  if (!safety.ok) return safety;
  const entries = dedupeEntries(parseProfile(text));
  const formatted = formatProfile(entries);
  if (formatted.length > cap) {
    return {
      ok: false,
      error: `Profile is ${formatted.length} chars; the cap is about ${cap} characters. Remove or shorten entries.`,
      text: formatted,
      entries,
      count: entries.length,
      cap,
    };
  }
  return writeProfileEntries(entries, opts);
}

function profilePromptBlock(profileText) {
  const body = String(profileText ?? "").trim();
  if (!body) return "";
  return (
    `\n--- User Profile (shared across Ket Code, Study, Routine and Talk) ---\n` +
    `This profile may change how you talk and help (tone, style, interests and preferences). ` +
    `It never changes your code, tools, safety rules or permissions.\n` +
    `Never store keys, passwords, tokens or file contents in memory or the profile. ` +
    `Ask the user before saving sensitive personal information.\n` +
    body
  );
}

function loadProfileBlock(dataDir) {
  if (!dataDir) return "";
  const p = readProfile({ dataDir });
  return profilePromptBlock(p.text);
}

// ---- memory nudge (Hermes-style), moved from the legacy engine to v2 ----
const MEMORY_NUDGE_NOTE =
  "MEMORY NUDGE (hidden, do not mention to the user): a number of user " +
  "turns have passed with no memory_write. If anything from this conversation is durable — facts " +
  "about Aniket, his projects, preferences or this PC — save it now via memory_write. If nothing is " +
  "durable, do nothing. Never save keys, passwords or file contents.";

/** Pure: hidden memory-save prompt after N user turns without a memory_write (Hermes-style). */
function memoryNudge({ turnsSinceWrite = 0, mode = "ask", counterCleared = false } = {}) {
  if (counterCleared) return null;
  if (mode === "plan") return null; // plan mode has no write tools — nudging would be wasted
  const n = Math.floor(Number(turnsSinceWrite) || 0);
  return n >= 10 ? MEMORY_NUDGE_NOTE : null;
}

// ---- searchable archive of past chats ----
function collectArchivedSessions({ dataDir, sessions } = {}) {
  if (sessions && typeof sessions === "object") {
    if (sessions.data && typeof sessions.data === "object") {
      return Object.values(sessions.data).filter((s) => s && typeof s === "object");
    }
    if (Array.isArray(sessions)) return sessions;
    if (typeof sessions.list === "function" && typeof sessions.get === "function") {
      return sessions.list().map((row) => sessions.get(row.id)).filter(Boolean);
    }
  }
  if (!dataDir) return [];
  try {
    const file = path.join(String(dataDir), "sessions.json");
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || typeof data !== "object") return [];
    return Object.values(data).filter((s) => s && typeof s === "object");
  } catch {
    return [];
  }
}

function makeSnippet(text, needle, radius = 90) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  const lower = s.toLowerCase();
  const idx = lower.indexOf(needle);
  if (idx < 0) return s.slice(0, radius * 2) + (s.length > radius * 2 ? "…" : "");
  const start = Math.max(0, idx - radius);
  const end = Math.min(s.length, idx + needle.length + radius);
  return (start > 0 ? "…" : "") + s.slice(start, end) + (end < s.length ? "…" : "");
}

/** Search past chats (titles, summaries, messages). Reads a SessionStore or sessions.json. */
function searchChats(query, { dataDir, sessions, limit = 20, excludeSessionId = null } = {}) {
  const q = String(query ?? "").trim().toLowerCase();
  const max = Math.max(1, Math.min(50, Number(limit) || 20));
  const list = collectArchivedSessions({ dataDir, sessions });
  if (!q) {
    const recent = list
      .slice()
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, max)
      .map((s) => ({
        sessionId: String(s.id ?? ""),
        title: String(s.title ?? "Untitled chat"),
        summary: String(s.summary ?? ""),
        updatedAt: s.updatedAt ?? 0,
        snippet: String(s.summary ?? "").slice(0, 180),
        score: 0,
      }));
    return { ok: true, query: "", total: recent.length, results: recent };
  }
  const terms = q.split(/\s+/).filter(Boolean);
  const results = [];
  for (const s of list) {
    const id = String(s.id ?? "");
    if (excludeSessionId && id === excludeSessionId) continue;
    const title = String(s.title ?? "Untitled chat");
    const summary = String(s.summary ?? "");
    const msgs = Array.isArray(s.msgs) ? s.msgs : [];
    const messageTexts = msgs
      .filter((m) => m && m.r !== "tool" && m.r !== "tool" && String(m.text ?? "").trim())
      .map((m) => String(m.text));
    const fields = [
      { kind: "title", text: title, weight: 5 },
      { kind: "summary", text: summary, weight: 3 },
      ...messageTexts.map((t) => ({ kind: "message", text: t, weight: 1 })),
    ];
    const hay = fields.map((f) => f.text.toLowerCase());
    const allTerms = terms.every((t) => hay.some((h) => h.includes(t)));
    if (!allTerms) continue;
    let score = 0;
    let snippet = "";
    let snippetKind = "";
    for (const f of fields) {
      const lower = f.text.toLowerCase();
      const hits = terms.filter((t) => lower.includes(t)).length;
      if (!hits) continue;
      score += f.weight * hits;
      if (!snippet && lower.includes(terms[0])) {
        snippet = makeSnippet(f.text, terms[0]);
        snippetKind = f.kind;
      }
    }
    if (!snippet) snippet = makeSnippet(fields[0]?.text ?? "", terms[0]);
    results.push({
      sessionId: id,
      title,
      mode: s.mode ?? 0,
      updatedAt: s.updatedAt ?? 0,
      summary: summary.slice(0, 400),
      snippet,
      snippetKind,
      score,
    });
  }
  results.sort((a, b) => b.score - a.score || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return { ok: true, query: q, total: results.length, results: results.slice(0, max) };
}

// ---- typed long-term memory records (global + project scope, relevance recall) ----
const { readJson, writeJsonAtomic } = require("../util.cjs");
const crypto = require("node:crypto");

const RECORD_KINDS = ["fact", "preference", "project"];
const MEMORY_FILE = "memory.json";
const PROJECT_RECORDS_REL = path.join(".ketcode", "memory", "records.json");
const MEMORY_STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "what", "when", "where", "which", "have", "from",
  "about", "into", "your", "you", "are", "was", "were", "will", "would", "could", "should", "does",
  "did", "can", "not", "but", "use", "using", "please", "hello", "there", "fix", "app", "code",
  "file", "make", "just", "like", "some", "then", "than", "them", "they", "his", "her", "its",
]);

function memoryFilePath(dataDir, projectDir, scope = "global") {
  if (scope === "project") return projectDir ? path.join(String(projectDir), PROJECT_RECORDS_REL) : null;
  return dataDir ? path.join(String(dataDir), MEMORY_FILE) : null;
}

function inferMemoryKind(key, value) {
  const t = `${key} ${value}`.toLowerCase();
  if (/\b(prefers?|likes?|dislikes?|favou?rite|style|tone|always|never|concise|short|verbose)\b/.test(t)) return "preference";
  if (/\b(project|repo|repository|codebase|stack|framework|deploy|build|package)\b/.test(t)) return "project";
  return "fact";
}

function recordId(scope, key) {
  return `m-${crypto.createHash("sha1").update(`${scope}:${key}`).digest("hex").slice(0, 10)}`;
}

function normalizeRecord(key, raw, scope = "global") {
  const obj = raw && typeof raw === "object" ? raw : { value: String(raw ?? "") };
  const k = String(key ?? obj.key ?? "").trim().slice(0, 80);
  const text = String(obj.value ?? obj.text ?? "").trim().slice(0, 8000);
  return {
    id: String(obj.id || recordId(scope === "project" ? "project" : "global", k)),
    key: k,
    value: text,
    text,
    scope: obj.scope === "project" || scope === "project" ? "project" : "global",
    kind: RECORD_KINDS.includes(obj.kind) ? obj.kind : inferMemoryKind(k, text),
    ts: Number(obj.ts) || Date.now(),
    hits: Math.max(0, Number(obj.hits) || 0),
    successes: Math.max(0, Number(obj.successes) || 0),
    tags: Array.isArray(obj.tags) ? obj.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 12) : [],
  };
}

function readRecordMap(file) {
  if (!file) return {};
  try {
    const raw = readJson(file, {});
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!k || k.startsWith("__")) continue;
      out[k] = normalizeRecord(k, v, file.includes("records.json") ? "project" : "global");
    }
    return out;
  } catch {
    return {};
  }
}

function writeRecordMap(file, map) {
  if (!file) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, map);
    return true;
  } catch {
    return false;
  }
}

function collectMemoryRecords({ dataDir, projectDir } = {}) {
  const records = [];
  const seen = new Set();
  for (const [scope, dir] of [["project", projectDir], ["global", dataDir]]) {
    const file = memoryFilePath(dataDir, projectDir, scope);
    if (!file) continue;
    const map = readRecordMap(file);
    for (const rec of Object.values(map)) {
      if (!rec.key && !rec.value) continue;
      const sig = `${rec.key.toLowerCase()}|${rec.value.toLowerCase()}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      records.push({ ...rec, scope: rec.scope === "project" || scope === "project" ? "project" : "global" });
    }
  }
  return records;
}

function memoryTokens(text) {
  const out = [];
  for (const tok of String(text ?? "").toLowerCase().split(/[^a-z0-9]+/)) {
    if (tok.length >= 2 && !MEMORY_STOP_WORDS.has(tok) && !out.includes(tok)) out.push(tok);
  }
  return out;
}

/** Rank records against the current user text: token overlap first, then kind/hits/recency. */
function rankMemoryRecords(records, query, { limit = 8, maxChars = 1800 } = {}) {
  const q = memoryTokens(query);
  const maxRows = Math.max(1, Math.min(50, Number(limit) || 8));
  const cap = Math.max(200, Number(maxChars) || 1800);
  const scored = (Array.isArray(records) ? records : []).map((r, idx) => {
    const hay = new Set(memoryTokens(`${r.key} ${r.value} ${(r.tags || []).join(" ")}`));
    let overlap = 0;
    for (const tok of q) if (hay.has(tok)) overlap += 1;
    const kindBoost = r.kind === "preference" ? 0.2 : r.kind === "project" ? 0.1 : 0;
    const usageBoost = Math.min(0.6, (r.hits || 0) * 0.05 + (r.successes || 0) * 0.1);
    const recency = r.ts ? Math.min(0.05, Math.max(0, (r.ts - 1700000000000) / 1e13)) : 0;
    return { rec: r, idx, score: overlap * 3 + kindBoost + usageBoost + recency };
  });
  scored.sort((a, b) => b.score - a.score || (b.rec.ts || 0) - (a.rec.ts || 0) || a.idx - b.idx);
  const picked = [];
  let chars = 0;
  let truncated = false;
  for (const { rec } of scored) {
    if (picked.length >= maxRows) { truncated = true; break; }
    const text = String(rec.value ?? rec.text ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const line = `- ${rec.key}: ${text}`;
    if (chars + line.length + 1 > cap) { truncated = true; continue; }
    picked.push({ rec, line });
    chars += line.length + 1;
  }
  let block = picked.map((p) => p.line).join("\n");
  if (truncated && block) block += "\n… (more facts available via memory_read)";
  return { block, picked: picked.map((p) => p.rec), total: scored.length, truncated };
}

/** Load + rank all stored records (global and project) for the current turn. */
function recallMemoryBlock({ dataDir, projectDir, query = "", limit = 8, maxChars = 1800 } = {}) {
  const records = collectMemoryRecords({ dataDir, projectDir });
  if (!records.length) return "";
  const ranked = rankMemoryRecords(records, query, { limit, maxChars });
  // Persist hit counters best-effort so often-recalled facts rise to the top later.
  try {
    const byScope = { global: new Map(), project: new Map() };
    for (const rec of ranked.picked) byScope[rec.scope === "project" ? "project" : "global"].set(rec.key, rec);
    for (const scope of ["global", "project"]) {
      const file = memoryFilePath(dataDir, projectDir, scope);
      if (!file) continue;
      const map = readRecordMap(file);
      let changed = false;
      for (const [k, rec] of byScope[scope]) {
        if (map[k]) { map[k] = { ...map[k], hits: (map[k].hits || 0) + 1 }; changed = true; }
      }
      if (changed) writeRecordMap(file, map);
    }
  } catch { /* hit counters are best-effort */ }
  return ranked.block;
}

/** Rank legacy plain-text memory lines by token overlap, capped with a memory_read hint. */
function rankMemoryText(raw, query = "", { maxChars = 1800, maxLines = 40 } = {}) {
  const lines = String(raw ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  const q = memoryTokens(query);
  const cap = Math.max(200, Number(maxChars) || 1800);
  const scored = lines.map((line, idx) => {
    const hay = new Set(memoryTokens(line));
    let overlap = 0;
    for (const tok of q) if (hay.has(tok)) overlap += 1;
    return { line, idx, score: overlap };
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const out = [];
  let chars = 0;
  let truncated = scored.length > maxLines;
  for (const item of scored) {
    const row = item.line.startsWith("- ") ? item.line : `- ${item.line}`;
    if (out.length >= maxLines) { truncated = true; break; }
    if (out.length && chars + row.length + 1 > cap) { truncated = true; break; }
    out.push(row.length > cap ? `${row.slice(0, cap - 1)}…` : row);
    chars += Math.min(row.length, cap) + 1;
  }
  let block = out.join("\n");
  if (block.length > cap) { block = `${block.slice(0, cap - 24)}…`; truncated = true; }
  if (truncated) block += "\n… (truncated; use memory_read for the full list)";
  return block;
}

/** Remove records by exact key, id, or substring match. Works on both global and project stores. */
function forgetMemory({ dataDir, projectDir, key = "", match = "", id = "" } = {}) {
  const wantKey = String(key ?? "").trim().toLowerCase();
  const wantId = String(id ?? "").trim();
  const needle = String(match ?? "").trim().toLowerCase();
  if (!wantKey && !wantId && !needle) return { ok: false, error: "Provide key, id, or match" };
  const removed = [];
  for (const scope of ["global", "project"]) {
    const file = memoryFilePath(dataDir, projectDir, scope);
    if (!file) continue;
    const map = readRecordMap(file);
    let changed = false;
    for (const [k, rec] of Object.entries(map)) {
      const kl = k.toLowerCase();
      const hit = (wantKey && kl === wantKey) ||
        (wantId && (rec.id === wantId || kl === wantId.toLowerCase())) ||
        (needle && (kl.includes(needle) || String(rec.value || "").toLowerCase().includes(needle)));
      if (!hit) continue;
      delete map[k];
      removed.push({ key: k, scope, kind: rec.kind, file });
      changed = true;
    }
    if (changed) writeRecordMap(file, map);
  }
  return { ok: true, removed, count: removed.length, ...(removed.length ? {} : { note: "No matching memory found" }) };
}

module.exports = {
  CHAT_SUMMARY_PREFIX,
  summaryMessage,
  withSummary,
  buildHistoryFromSessionWithSummary,
  updateChatSummaryInBackground,
  maybeSummarize,
  PROFILE_CAP,
  PROFILE_FILE,
  PROFILE_HEADER,
  profilePath,
  parseProfile,
  formatProfile,
  mergeEntries,
  readProfile,
  addProfileEntry,
  updateProfileEntry,
  deleteProfileEntry,
  clearProfile,
  setProfileText,
  profilePromptBlock,
  loadProfileBlock,
  collectArchivedSessions,
  searchChats,
  detectSecret,
  detectFileContents,
  validateMemoryContent,
  detectSensitivePersonal,
  sensitiveConfirmation,
  MEMORY_NUDGE_NOTE,
  memoryNudge,
  RECORD_KINDS,
  MEMORY_FILE,
  PROJECT_RECORDS_REL,
  memoryFilePath,
  normalizeRecord,
  readRecordMap,
  writeRecordMap,
  collectMemoryRecords,
  rankMemoryRecords,
  recallMemoryBlock,
  rankMemoryText,
  forgetMemory,
};
