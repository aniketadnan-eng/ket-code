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

/** Prepend the chat summary to a history list (once). */
function withSummary(history, summary) {
  const list = Array.isArray(history) ? history : [];
  const msg = summaryMessage(summary);
  if (!msg) return list;
  if (list.some((m) => m && m.role === "system" && String(m.text ?? m.content ?? "").startsWith("[Summary of the earlier part"))) {
    return list;
  }
  return [msg, ...list];
}

/** Reopen: summary + recent messages, not the whole chat. */
function buildHistoryFromSessionWithSummary(
  sessionMsgs,
  { summary = "", includeToolMessages = true, keepRecent = 24 } = {}
) {
  const { buildHistoryFromSession } = require("./history.cjs");
  const recent = buildHistoryFromSession(sessionMsgs, { includeToolMessages, keepRecent });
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
    if (seen.some((s) => s === lower || s.includes(lower) || lower.includes(s))) continue;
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
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, "utf8");
  } catch (err) {
    return { ok: false, error: `Could not save profile: ${err?.message ?? err}` };
  }
  return { ok: true, path: p, text, entries: parseProfile(text), count: parseProfile(text).length, cap: PROFILE_CAP };
}

function addProfileEntry(entry, opts = {}) {
  const text = normalizeEntryText(entry);
  if (!text) return { ok: false, error: "Profile entry is empty" };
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
  const text = normalizeEntryText(newText);
  if (!text) return { ok: false, error: "Profile entry is empty" };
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
  return `\n--- User Profile (shared across Ket Code, Study, Routine and Talk) ---\n${body}`;
}

function loadProfileBlock(dataDir) {
  if (!dataDir) return "";
  const p = readProfile({ dataDir });
  return profilePromptBlock(p.text);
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
};
