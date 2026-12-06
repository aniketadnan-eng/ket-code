// KetCode V5.14.2 — the Ket event log: an append-only JSONL file at <dataDir>/ket-events.log.
// "Log it": every turn, escalation, failed action and fix attempt lands here so the user
// can always see exactly WHAT went wrong and WHEN (Settings → Data → open folder).
const fs = require("node:fs");
const path = require("node:path");

const MAX_ENTRY_CHARS = 6000;

/** Appends one JSON line { t, kind, text, meta }. Never throws. */
function logEvent(dataDir, { kind, text = "", meta = null } = {}) {
  if (!dataDir || typeof dataDir !== "string") return false;   // no dir -> no log (never fall back to cwd)
  try {
    const file = path.join(String(dataDir ?? ""), "ket-events.log");
    const entry = {
      t: new Date().toISOString(),
      kind: String(kind ?? "event").slice(0, 40),
      text: String(text ?? "").slice(0, MAX_ENTRY_CHARS),
    };
    if (meta) entry.meta = JSON.parse(JSON.stringify(meta)); // must stay serialisable
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
    return true;
  } catch { /* read-only profile or disk full — logging must never break a turn */ }
  return false;
}

/** Reads the newest `limit` entries (for a future viewer / the ask-for-help text). */
function readEvents(dataDir, { limit = 50 } = {}) {
  try {
    const file = path.join(String(dataDir ?? ""), "ket-events.log");
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    return lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

module.exports = { logEvent, readEvents };
