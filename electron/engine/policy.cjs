"use strict";

/**
 * Permission decision table for Engine v2.
 *
 * Hard safety floor:
 * `alwaysAllowed` MUST NEVER bypass confirmation for destructive actions
 * unless `fullAccess` is explicitly `true`.
 */

const READ_ONLY_TOOLS = new Set(["read_file", "list_dir", "grep", "glob", "search_files", "list_files", "task_plan", "plan_task", "load_skill", "search_chats", "memory_read", "web_consult", "news_fetch", "web_search", "spawn_subagents", "spawn_subagent"]);
const WRITE_TOOLS = new Set(["write_file", "edit_file", "memory_profile", "memory_write", "memory_forget", "skill_save", "routine"]);

const DESTRUCTIVE_CMD_PATTERNS = [
  /\brm\s+(-[rf]+\s+|\/|-recurse|-force)/i,
  /\bri\b.*(-recurse|-force)/i,
  /\bdel\s+\/[fqs]/i,
  /\berase\s+\/[fqs]/i,
  /\brmdir\s+\/s/i,
  /\bRemove-Item\b.*(-Recurse|-Force)/i,
  /\b(Set-Content|Out-File|Clear-Content)\b/i,
  /\b(Stop-Process\b.*-Force|taskkill\s+\/f)/i,
  /\b(diskpart|reg\s+delete)\b/i,
  /\bformat\s+[a-z]:/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+push\s+--force\b/i,
  /\bgit\s+clean\s+-[fd]/i,
  /\bshutdown\b/i,
  /\brestart-computer\b/i,
  /\bstop-computer\b/i,
];

function isDestructiveAction(toolName, args = {}) {
  if (toolName === "run_command") {
    const cmd = String(args.command || "");
    return DESTRUCTIVE_CMD_PATTERNS.some((re) => re.test(cmd));
  }
  if (toolName === "clean_laptop") return args?.apply === true;
  if (toolName === "pc_maintenance") return String(args?.action || "").toLowerCase() === "maintain";
  return false;
}

/**
 * Decide whether a tool call is "allow", "ask", or "deny".
 * @param {object} opts
 * @param {string} opts.toolName
 * @param {object} opts.args
 * @param {string} opts.mode - "plan" | "ask" | "edit" | "auto"
 * @param {Set<string>|Array<string>} [opts.alwaysAllowed]
 * @param {boolean} [opts.fullAccess]
 * @returns {{ decision: "allow"|"ask"|"deny", destructive: boolean, reason?: string }}
 */
function evaluatePolicy({ toolName, args = {}, mode = "ask", alwaysAllowed = [], fullAccess = false }) {
  const allowedSet = alwaysAllowed instanceof Set ? alwaysAllowed : new Set(alwaysAllowed || []);
  const destructive = isDestructiveAction(toolName, args);
  const routineList = toolName === "routine" && String(args && args.action || "").trim().toLowerCase() === "list";

  // Plan mode: read-only only (viewing the shared profile is read-only)
  if (toolName === "memory_profile" && ["view", "list"].includes(String(args?.action || "").toLowerCase())) {
    return { decision: "allow", destructive: false };
  }
  if (mode === "plan") {
    if (READ_ONLY_TOOLS.has(toolName) || routineList) {
      return { decision: "allow", destructive: false };
    }
    return { decision: "deny", destructive, reason: "Plan mode only allows read-only tools" };
  }

  // Hard safety floor: destructive actions require confirmation unless fullAccess === true
  if (destructive) {
    if (fullAccess === true) {
      return { decision: "allow", destructive: true };
    }
    return {
      decision: "ask",
      destructive: true,
      reason: "Destructive command requires explicit confirmation (fullAccess is off)",
    };
  }

  if (READ_ONLY_TOOLS.has(toolName) || routineList) {
    return { decision: "allow", destructive: false };
  }

  if (fullAccess === true || mode === "auto") {
    return { decision: "allow", destructive: false };
  }

  if (mode === "edit" && WRITE_TOOLS.has(toolName)) {
    return { decision: "allow", destructive: false };
  }

  if (allowedSet.has(toolName)) {
    return { decision: "allow", destructive: false };
  }

  return { decision: "ask", destructive: false, reason: `Tool '${toolName}' requires approval in '${mode}' mode` };
}

module.exports = { evaluatePolicy, isDestructiveAction, READ_ONLY_TOOLS, WRITE_TOOLS };
