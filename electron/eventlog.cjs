"use strict";

/**
 * Engine/doctor event log: JSON lines in <dataDir>/events.log, rotated at 5 MB.
 * API keys and bearer tokens are redacted before anything is written.
 */
const fs = require("node:fs");
const path = require("node:path");

const FILE_NAME = "events.log";
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_STRING = 500;
const SENSITIVE_KEY_RE =
  /^(?:api[_-]?key|authorization|auth|token|access[_-]?token|refresh[_-]?token|secret|password|passwd|credential|credential[_-]?key|apiKeyEnc|private[_-]?key)$/i;

function eventsLogPath(dataDir) {
  if (!dataDir) return "";
  const raw = String(dataDir);
  return path.basename(raw).toLowerCase() === FILE_NAME ? raw : path.join(raw, FILE_NAME);
}

function redactString(value) {
  let s = String(value ?? "");
  s = s.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}\b/g, "[redacted]");
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{6,}/gi, "$1[redacted]");
  s = s.replace(
    /((?:api[_-]?key|key|token|secret|password)["'\s:=]+)[A-Za-z0-9._~+/-]{6,}/gi,
    "$1[redacted]"
  );
  s = s.replace(/([?&](?:api[_-]?key|key|token)=)[^&\s]+/gi, "$1[redacted]");
  if (s.length > MAX_STRING) s = `${s.slice(0, MAX_STRING)}…`;
  return s;
}

function redactValue(value, key = "", depth = 0) {
  if (key && SENSITIVE_KEY_RE.test(key)) return "[redacted]";
  if (value == null) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth > 6) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactValue(v, "", depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, k, depth + 1);
    return out;
  }
  return redactString(`${String(value)}`);
}

function rotate(file) {
  const backup = `${file}.1`;
  try {
    fs.rmSync(backup, { force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.renameSync(file, backup);
  } catch {
    /* ignore */
  }
}

/** Append one redacted JSON line. Never throws; returns true on write. */
function appendEvent(dataDirOrFile, event = {}, opts = {}) {
  try {
    if (!dataDirOrFile) return false;
    const file = eventsLogPath(dataDirOrFile);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const maxBytes = Number(opts.maxBytes ?? MAX_BYTES) || MAX_BYTES;
    const safe = redactValue({ ts: new Date().toISOString(), ...(event && typeof event === "object" ? event : {}) });
    const line = `${JSON.stringify(safe)}\n`;
    try {
      const st = fs.statSync(file);
      if (st.size > 0 && st.size + Buffer.byteLength(line, "utf8") > maxBytes) rotate(file);
    } catch {
      /* file does not exist yet */
    }
    fs.appendFileSync(file, line, "utf8");
    return true;
  } catch {
    return false;
  }
}

/** Read parsed event lines from <dataDir>/events.log (helper for diagnostics/tests). */
function readEvents(dataDirOrFile) {
  try {
    const file = eventsLogPath(dataDirOrFile);
    if (!file || !fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

module.exports = {
  appendEvent,
  readEvents,
  eventsLogPath,
  redactString,
  MAX_BYTES,
  FILE_NAME,
};
