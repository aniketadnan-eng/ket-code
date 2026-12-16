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
      return val;
    }
  }
  return val;
}

/**
 * Parse raw tool arguments (string or object) and coerce any JSON-stringified
 * array/object fields according to optional schema hints.
 */
function parseToolArgs(rawArgs, schema) {
  let obj = rawArgs;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return { ok: false, error: "Invalid JSON in tool arguments", args: {} };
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

module.exports = { parseToolArgs, tryParseJson };
