"use strict";

/**
 * Strict schema definitions and validator for Engine v2 tools.
 */

const TOOL_SCHEMAS = {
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
  write_file: {
    required: ["path", "content"],
    properties: {
      path: { type: "string" },
      content: { type: "string" },
    },
  },
  edit_file: {
    required: ["path", "old_string", "new_string"],
    properties: {
      path: { type: "string" },
      old_string: { type: "string" },
      new_string: { type: "string" },
      replace_all: { type: "boolean" },
    },
  },
  list_dir: {
    required: [],
    properties: {
      path: { type: "string" },
    },
  },
  study_repo: {
    required: [],
    properties: {
      path: { type: "string" },
      max_files: { type: "integer" },
    },
  },
  grep: {
    required: ["pattern"],
    properties: {
      pattern: { type: "string" },
      query: { type: "string" },
      path: { type: "string" },
      dir: { type: "string" },
      include: { type: "string" },
    },
  },
  glob: {
    required: ["pattern"],
    properties: {
      pattern: { type: "string" },
      path: { type: "string" },
      limit: { type: "integer" },
    },
  },
  run_command: {
    required: ["command"],
    properties: {
      command: { type: "string" },
      cwd: { type: "string" },
      timeout_ms: { type: "integer" },
    },
  },
  task_plan: {
    required: ["action"],
    properties: {
      action: { type: "string" },
      tasks: { type: "array" },
      items: { type: "array" },
      id: { type: "string" },
      title: { type: "string" },
      status: { type: "string" },
      note: { type: "string" },
    },
  },
  memory_profile: {
    required: ["action"],
    properties: {
      action: { type: "string" },
      entry: { type: "string" },
      index: { type: "integer" },
      match: { type: "string" },
      confirm_sensitive: { type: "boolean" },
    },
  },
  memory_write: {
    required: ["key", "value"],
    properties: {
      key: { type: "string" },
      value: { type: "string" },
      confirm_sensitive: { type: "boolean" },
    },
  },
  memory_read: {
    required: [],
    properties: { key: { type: "string" } },
  },
  search_chats: {
    required: ["query"],
    properties: {
      query: { type: "string" },
      limit: { type: "integer" },
    },
  },
  load_skill: {
    required: ["name"],
    properties: {
      name: { type: "string" },
    },
  },
  web_consult: {
    required: ["question"],
    properties: {
      question: { type: "string" },
      files: { type: "array" },
      error_trace: { type: "string" },
    },
  },
  news_fetch: {
    required: ["query"],
    properties: {
      query: { type: "string" },
      window_days: { type: "integer" },
      limit: { type: "integer" },
    },
  },
  web_search: {
    required: ["query"],
    properties: {
      query: { type: "string" },
      limit: { type: "integer" },
    },
  },
  plan_task: {
    required: ["goal"],
    properties: {
      goal: { type: "string" },
      context: { type: "string" },
    },
  },
  computer_use: {
    required: ["action"],
    properties: {
      action: { type: "string" },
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
  spawn_subagents: {
    required: ["agents"],
    properties: {
      agents: { type: "array" },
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
  pc_maintenance: {
    required: ["action"],
    properties: {
      action: { type: "string" },
    },
  },
  clean_laptop: {
    required: [],
    properties: {
      categories: { type: "array" },
      apply: {},
    },
  },
};

function matchesType(val, type) {
  if (type === "array") return Array.isArray(val);
  if (type === "object") return val !== null && typeof val === "object" && !Array.isArray(val);
  if (type === "integer") return typeof val === "number" && Number.isInteger(val);
  if (type === "number") return typeof val === "number" && !Number.isNaN(val);
  if (type === "boolean") return typeof val === "boolean";
  if (type === "string") return typeof val === "string";
  return true;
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
      return { ok: false, error: `Missing required argument '${req}' for ${toolName}` };
    }
  }

  for (const [key, spec] of Object.entries(schema.properties || {})) {
    if (args[key] !== undefined && args[key] !== null) {
      if (!matchesType(args[key], spec.type)) {
        return {
          ok: false,
          error: `Argument '${key}' for ${toolName} must be ${spec.type}, got ${Array.isArray(args[key]) ? "array" : typeof args[key]}`,
        };
      }
    }
  }

  return { ok: true };
}

module.exports = { TOOL_SCHEMAS, validateToolArgs };
