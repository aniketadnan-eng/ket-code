"use strict";

/**
 * Central argument parser with automatic JSON-string coercion for arrays/objects.
 * Eliminates malformed `tasks`, `files`, `agents`, etc. when models double-encode JSON.
 */

function tryParseJson(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return val;
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      const repaired = repairJson(trimmed);
      if (repaired !== null) return repaired;
      return val;
    }
  }
  const repaired = repairJson(trimmed);
  if (repaired !== null && typeof repaired === "object") return repaired;
  return val;
}

/**
 * Parse raw tool arguments (string or object) and coerce any JSON-stringified
 * array/object fields according to optional schema hints.
 */
/**
 * Best-effort repair of malformed JSON strings produced by models:
 *  - trailing commas
 *  - single-quoted strings
 *  - unquoted object keys
 *  - extracting the first JSON object/array from surrounding prose
 * Returns the original string if no repair succeeds.
 */
function repairJson(str) {
  if (typeof str !== "string") return str;
  const trimmed = str.trim();
  if (!trimmed) return str;
  const attempts = [];
  attempts.push(trimmed);
  // strip markdown fences
  const fenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (fenced !== trimmed) attempts.push(fenced);
  // extract first balanced {...} or [...]
  const objMatch = trimmed.match(/\{[\s\S]*\}/);
  if (objMatch) attempts.push(objMatch[0]);
  const arrMatch = trimmed.match(/\[[\s\S]*\]/);
  if (arrMatch) attempts.push(arrMatch[0]);

  for (const cand of attempts) {
    // trailing commas
    let t = cand.replace(/,(\s*[}\]])/g, "$1");
    // single-quoted strings -> double-quoted strings
    t = t.replace(/'([^']*)'/g, '"$1"');
    // unquoted keys: key: -> "key":
    t = t.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3');
    try {
      return JSON.parse(t);
    } catch {
      // continue
    }
  }
  return null;
}

function parseToolArgs(rawArgs, schema) {
  let obj = rawArgs;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      const repaired = repairJson(obj);
      if (repaired !== null) {
        obj = repaired;
      } else {
        return { ok: false, error: "Invalid JSON in tool arguments", args: {} };
      }
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, error: "Tool arguments must be a JSON object", args: {} };
  }

  const out = { ...obj };
  const props = schema?.properties || {};

  for (const [key, val] of Object.entries(out)) {
    const expectedType = props[key]?.type;
    if (typeof val === "string") {
      if (expectedType === "array" || expectedType === "object") {
        out[key] = tryParseJson(val);
      } else if (expectedType === "boolean") {
        if (val === "true") out[key] = true;
        else if (val === "false") out[key] = false;
      } else if (expectedType === "number" || expectedType === "integer") {
        const n = Number(val);
        if (!Number.isNaN(n) && val.trim() !== "") out[key] = n;
      } else if (!expectedType) {
        // Opportunistically coerce obvious JSON arrays/objects
        const parsed = tryParseJson(val);
        if (typeof parsed === "object" && parsed !== null) {
          out[key] = parsed;
        }
      }
    }
  }

  return { ok: true, args: out };
}

module.exports = { parseToolArgs, tryParseJson, repairJson };
