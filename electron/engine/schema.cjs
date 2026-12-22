"use strict";

/**
 * Strict schema definitions and validator for Engine v2 tools.
 *
 * Single source of truth: the canonical JSON schemas live in `ENGINE_TOOL_DEFS`
 * (`tools.cjs`). `TOOL_SCHEMAS` is derived from them so the prompt/tool list and the
 * argument validator can never drift apart. Legacy aliases (search_files, list_files,
 * spawn_subagent) that are not advertised to new models are merged in below.
 */

const { ENGINE_TOOL_DEFS } = require("./tools.cjs");

/** Flatten an advertised JSON schema into the compact shape the validator uses. */
function fromInputSchema(inputSchema = {}) {
  const properties = {};
  for (const [k, v] of Object.entries(inputSchema?.properties || {})) {
    const spec = {};
    if (typeof v?.type === "string") spec.type = v.type;
    if (Array.isArray(v?.enum)) spec.enum = v.enum.slice();
    if (v?.items && typeof v.items === "object") spec.items = v.items;
    properties[k] = spec;
  }
  return { required: [...(inputSchema?.required || [])], properties };
}

// Extras that are valid tool names for older prompts / alias calls but are not
// advertised in ENGINE_TOOL_DEFS (or add accepted fields to an advertised schema).
const EXTRA_SCHEMAS = {
  read_file: {
    required: ["path"],
    properties: {
      path: { type: "string" },
      start_line: { type: "integer" },
      end_line: { type: "integer" },
      offset: { type: "integer" },
      limit: { type: "integer" },
    },
  },
  computer_use: {
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["list_windows", "open_app", "focus_window", "type_text", "press_key", "click", "wait", "read_text", "screenshot"] },
      app: { type: "string" },
      args: {},
      window: { type: "string" },
      pid: { type: "integer" },
      text: { type: "string" },
      key: { type: "string" },
      keys: { type: "string" },
      sendkeys: { type: "string" },
      x: { type: "integer" },
      y: { type: "integer" },
      clicks: { type: "integer" },
      button: { type: "string" },
      path: { type: "string" },
      ms: { type: "integer" },
      wait_ms: { type: "integer" },
      select_all: { type: "boolean" },
    },
  },
  spawn_subagent: {
    required: [],
    properties: {
      title: { type: "string" },
      prompt: { type: "string" },
      task: { type: "string" },
    },
  },
  search_files: {
    required: ["query"],
    properties: {
      query: { type: "string" },
      path: { type: "string" },
    },
  },
  list_files: {
    required: [],
    properties: {
      path: { type: "string" },
    },
  },
};

const TOOL_SCHEMAS = {};
for (const def of ENGINE_TOOL_DEFS) {
  if (def && def.name && def.inputSchema) TOOL_SCHEMAS[def.name] = fromInputSchema(def.inputSchema);
}
for (const [name, extra] of Object.entries(EXTRA_SCHEMAS)) {
  const base = TOOL_SCHEMAS[name] || { required: [], properties: {} };
  const properties = { ...base.properties };
  for (const [k, v] of Object.entries(extra.properties || {})) {
    if (!(k in properties)) properties[k] = v;
  }
  TOOL_SCHEMAS[name] = {
    required: [...new Set([...(base.required || []), ...(extra.required || [])])],
    properties,
  };
}

function matchesType(val, type) {
  if (!type) return true;
  if (type === "array") return Array.isArray(val);
  if (type === "object") return val !== null && typeof val === "object" && !Array.isArray(val);
  if (type === "integer") return typeof val === "number" && Number.isInteger(val);
  if (type === "number") return typeof val === "number" && !Number.isNaN(val);
  if (type === "boolean") return typeof val === "boolean";
  if (type === "string") return typeof val === "string";
  return true;
}

function gotType(val) {
  return Array.isArray(val) ? "array" : val === null ? "null" : typeof val;
}

function formatError(path, toolName, spec, val) {
  const lower = Array.isArray(val) ? "array" : typeof val;
  const expected = spec.type ? `${spec.type}` : "value";
  let msg = `Argument '${path}' for ${toolName} must be ${expected}, got ${gotType(val)}`;
  if (Array.isArray(spec.enum)) {
    msg = `Argument '${path}' for ${toolName} must be one of: ${spec.enum.join(", ")} (got ${JSON.stringify(val)})`;
  } else if (spec.type && !matchesType(val, spec.type)) {
    // include a compact hint for common model mistakes (e.g. "7" instead of 7)
    msg += ` - provide an actual ${spec.type} (${lower} is not accepted)`;
  }
  return msg;
}

/**
 * Validate a nested value against a schema spec.
 * Returns { ok: true } or { ok: false, error }.
 */
function validateValue(value, spec, pathLabel, toolName, { allowEmptyString = false } = {}) {
  if (!spec) return { ok: true };
  if (spec.type && !matchesType(value, spec.type)) {
    return { ok: false, error: formatError(pathLabel, toolName, spec, value) };
  }
  if (Array.isArray(spec.enum) && !spec.enum.includes(value)) {
    return { ok: false, error: formatError(pathLabel, toolName, spec, value) };
  }
  if (spec.type === "array" && spec.items) {
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      const itemPath = `${pathLabel}[${i}]`;
      if (spec.items.type && !matchesType(item, spec.items.type)) {
        return { ok: false, error: formatError(itemPath, toolName, spec.items, item) };
      }
      if (spec.items.type === "object" || spec.items.properties) {
        if (!matchesType(item, "object")) {
          return { ok: false, error: formatError(itemPath, toolName, { type: "object" }, item) };
        }
        for (const req of spec.items.required || []) {
          if (item[req] === undefined || item[req] === null || item[req] === "") {
            return {
              ok: false,
              error: `Missing required argument '${itemPath}.${req}' for ${toolName}. Provide an object with: ${(spec.items.required || []).join(", ")}`,
            };
          }
        }
        for (const [k, subSpec] of Object.entries(spec.items.properties || {})) {
          if (item[k] === undefined || item[k] === null) continue;
          const sub = validateValue(item[k], subSpec, `${itemPath}.${k}`, toolName, { allowEmptyString });
          if (!sub.ok) return sub;
        }
      }
    }
  }
  return { ok: true };
}

function validateToolArgs(toolName, args) {
  const schema = TOOL_SCHEMAS[toolName];
  if (!schema) {
    return { ok: true }; // Unknown/custom tools pass through
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, error: `Arguments for ${toolName} must be an object` };
  }

  const ALLOW_EMPTY_STRING = new Set(["new_string", "content"]);
  for (const req of schema.required || []) {
    if (args[req] === undefined || args[req] === null || (!ALLOW_EMPTY_STRING.has(req) && args[req] === "")) {
      return {
        ok: false,
        error: `Missing required argument '${req}' for ${toolName}. Required: ${(schema.required || []).join(", ")}`,
      };
    }
  }

  for (const [key, spec] of Object.entries(schema.properties || {})) {
    if (args[key] === undefined || args[key] === null) continue;
    if (!spec) continue;
    const res = validateValue(args[key], spec, key, toolName, { allowEmptyString: ALLOW_EMPTY_STRING.has(key) });
    if (!res.ok) return res;
  }

  return { ok: true };
}

module.exports = { TOOL_SCHEMAS, validateToolArgs };
