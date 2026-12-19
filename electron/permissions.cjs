// KetCode Endurance — OpenCode-style declarative permissions.
// Pure CommonJS, no native dependencies.
// Rules are evaluated in order; first match wins.
// Default: read = allow, write = ask, dangerous = ask, external = ask

"use strict";

const path = require("node:path");

/**
 * Default permission rules (lowest priority - can be overridden by AGENTS.md)
 * Order matters: first match wins
 */
const DEFAULT_RULES = [
  // Highest priority: protect sensitive secret files
  { pattern: "**/.env", action: "ask", reason: "Contains secrets/credentials" },
  { pattern: "**/.env.*", action: "ask", reason: "Contains secrets/credentials" },
  { pattern: "**/*.pem", action: "ask", reason: "Private key file" },
  { pattern: "**/id_rsa*", action: "ask", reason: "SSH private key" },
  { pattern: "**/id_ed25519*", action: "ask", reason: "SSH private key" },
  { pattern: "**/*.key", action: "ask", reason: "Private key file" },
  { pattern: "**/secrets/**", action: "ask", reason: "Secrets directory" },
  { pattern: "**/credentials/**", action: "ask", reason: "Credentials directory" },
  
  // Protect KetCode's own data
  { pattern: "%APPDATA%/KetCode/**", action: "deny", reason: "KetCode protected appdata" },
  { pattern: "AppData/Roaming/KetCode/**", action: "deny", reason: "KetCode protected appdata" },
  
  // External directory writes require approval
  // This is handled dynamically in checkPermission based on workspace boundary
  
  // Default allow for reads within workspace
  { pattern: "**", action: "allow", operation: "read", reason: "Default read access" },
  
  // Default ask for writes within workspace
  { pattern: "**", action: "ask", operation: "write", reason: "Default write access requires approval" },
  
  // Default ask for dangerous operations
  { pattern: "**", action: "ask", operation: "dangerous", reason: "Dangerous operations require approval" },
];

/**
 * Normalize a path for matching (Windows backslashes -> forward slashes)
 */
function normalizePath(p) {
  return String(p ?? "").replace(/\\/g, "/");
}

/**
 * Check if a path is within the workspace
 */
function isWithinWorkspace(filePath, workspaceDir) {
  const absFile = path.resolve(String(filePath ?? ""));
  const absWorkspace = path.resolve(String(workspaceDir ?? ""));
  const relative = path.relative(absWorkspace, absFile);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Match a path against a glob pattern (supports **, *, ?)
 */
function matchGlob(pattern, filepath) {
  const regexPattern = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&") // escape regex special chars except * ? **
    .replace(/\*\*/g, "GLOBSTAR") // placeholder for **
    .replace(/\*/g, "[^/]*") // * matches anything except /
    .replace(/\?/g, "[^/]") // ? matches single char except /
    .replace(/GLOBSTAR/g, ".*"); // ** matches anything including /
  
  const regex = new RegExp(`^${regexPattern}$`, "i");
  return regex.test(normalizePath(filepath));
}

/**
 * Load AGENTS.md rules from workspace root and .ket/ directory
 * @returns {Array} - Array of rule objects
 */
function loadAgentsMdRules(workspaceDir) {
  const rules = [];
  const possiblePaths = [
    path.join(workspaceDir, "AGENTS.md"),
    path.join(workspaceDir, ".ket", "AGENTS.md"),
  ];
  
  for (const agentsPath of possiblePaths) {
    try {
      const fs = require("node:fs");
      if (fs.existsSync(agentsPath)) {
        const content = fs.readFileSync(agentsPath, "utf8");
        // Parse AGENTS.md for permission rules
        // Format: 
        // ## Permissions
        // - allow: read **/*.md
        // - ask: write **/*.env
        // - deny: write **/secrets/**
        const permissionSection = content.split(/##\s*[Pp]ermissions/i)[1];
        if (permissionSection) {
          const lines = permissionSection.split("\n");
          for (const line of lines) {
            const trimmed = line.trim();
            const match = trimmed.match(/^[-*]\s*(allow|ask|deny):\s*(read|write|dangerous)?\s*(.+)/i);
            if (match) {
              const action = match[1].toLowerCase();
              const operation = match[2] ? match[2].toLowerCase() : null;
              const pattern = match[3].trim();
              if (["allow", "ask", "deny"].includes(action)) {
                rules.push({
                  pattern,
                  action,
                  operation: operation || null,
                  reason: `From AGENTS.md: ${trimmed}`,
                  source: "AGENTS.md",
                });
              }
            }
          }
        }
      }
    } catch {
      // Ignore errors loading AGENTS.md
    }
  }
  
  return rules;
}

/**
 * Check permission for a tool operation on a file path
 * @param {Object} opts - Options
 * @param {string} opts.filePath - Absolute or relative file path
 * @param {string} opts.operation - "read" | "write" | "dangerous"
 * @param {string} opts.workspaceDir - Workspace root directory
 * @param {boolean} opts.fullAccess - Whether full access mode is enabled
 * @returns {Object} - { action: "allow"|"ask"|"deny", reason: string, matchedRule: Object|null }
 */
function checkPermission({ filePath, operation, workspaceDir, fullAccess = false }) {
  const normPath = normalizePath(filePath);
  const isExternal = !isWithinWorkspace(filePath, workspaceDir);
  
  // Build rule list: AGENTS.md rules (highest priority) + defaults
  const agentsRules = loadAgentsMdRules(workspaceDir);
  const allRules = [...agentsRules, ...DEFAULT_RULES];
  
  for (const rule of allRules) {
    // Check if rule applies to this operation
    if (rule.operation && rule.operation !== operation) continue;
    
    // Check if pattern matches
    const testPath = isExternal ? path.relative(workspaceDir, filePath) : filePath;
    if (matchGlob(rule.pattern, testPath)) {
      // Full access is convenience for ordinary workspace edits, never a bypass for
      // credential/private-key protection. Sensitive-path rules are unconditional.
      let action = rule.action;
      const protectedPath = /(^|\/)(?:\.env(?:\..*)?|secrets|credentials)(?:\/|$)|(^|\/)(?:[^/]+\.(?:pem|key)|id_rsa[^/]*|id_ed25519[^/]*)$/i.test(normPath);
      if (fullAccess && action === "ask" && operation === "write" && !isExternal && !protectedPath) {
        action = "allow";
      }
      // Dangerous operations always ask even in fullAccess
      if (fullAccess && action === "ask" && operation === "dangerous") {
        action = "ask";
      }
      // External directory writes always ask
      if (action === "allow" && operation === "write" && isExternal) {
        action = "ask";
      }
      
      return {
        action,
        reason: rule.reason,
        matchedRule: { ...rule, action }, // return the effective action
      };
    }
  }
  
  // Fallback (should never reach here due to catch-all defaults)
  return {
    action: operation === "read" ? "allow" : "ask",
    reason: "Default fallback",
    matchedRule: null,
  };
}

/**
 * Check if a tool call requires approval based on permissions
 * @param {Object} opts - Options
 * @param {Object} opts.tool - Tool definition (with approval property)
 * @param {Object} opts.args - Tool arguments
 * @param {string} opts.workspaceDir - Workspace root
 * @param {boolean} opts.fullAccess - Full access mode
 * @returns {Object} - { needsApproval: boolean, action: "allow"|"ask"|"deny", reason: string }
 */
function checkToolPermission({ tool, args, workspaceDir, fullAccess }) {
  if (!tool) return { needsApproval: false, action: "allow", reason: "Unknown tool" };
  
  const approval = tool.approval || "read";
  const operation = approval === "dangerous" ? "dangerous" : approval;
  
  // For file operations, check the file path
  let filePath = args?.path || args?.file_path || args?.target || "";
  
  // For run_command, check if it's a destructive command
  if (tool.name === "run_command") {
    return { needsApproval: true, action: "ask", reason: "Shell commands always require approval" };
  }
  
  // For other tools with file paths
  if (filePath) {
    const perm = checkPermission({ filePath, operation, workspaceDir, fullAccess });
    return {
      needsApproval: perm.action === "ask",
      action: perm.action,
      reason: perm.reason,
    };
  }
  
  // For tools without file paths, use the tool's approval class
  if (approval === "read") return { needsApproval: false, action: "allow", reason: "Read-only tool" };
  if (approval === "dangerous") return { needsApproval: true, action: "ask", reason: "Dangerous operation" };
  if (approval === "write") {
    if (fullAccess) return { needsApproval: false, action: "allow", reason: "Full access mode" };
    return { needsApproval: true, action: "ask", reason: "Write operation requires approval" };
  }
  
  return { needsApproval: false, action: "allow", reason: "Default allow" };
}

/**
 * isDestructiveCommand - keep the existing unbypassable check as highest priority
 * This should be called BEFORE checkToolPermission for dangerous commands
 */
function isDestructiveCommand(command) {
  const c = String(command ?? "");
  if (!c.trim()) return false;
  // Protected KetCode appdata directory
  if (/%APPDATA%[\\/]+KetCode|AppData[\\/]+Roaming[\\/]+KetCode/i.test(c)) return true;
  // System-level destructive commands (Windows / PowerShell / DB)
  if (/\b(?:format\s+|format\.com|diskpart|shutdown|reg\s+delete|Clear-Content|Format-Volume|Stop-Computer|Restart-Computer)\b/i.test(c)) return true;
  if (/\bDROP\s+(?:TABLE|DATABASE)\b/i.test(c)) return true;
  if (/\b(?:rm\s+-rf|rd\s+\/s\s+\/q|del\s+\/s\s+\/q|Remove-Item\s+-Recurse\s+-Force)\b/i.test(c)) return true;
  if (/\b(?:mkfs|fdisk|parted|dd\s+if=)\b/i.test(c)) return true;
  return false;
}

module.exports = {
  checkPermission,
  checkToolPermission,
  isDestructiveCommand,
  DEFAULT_RULES,
  loadAgentsMdRules,
  matchGlob,
  isWithinWorkspace,
};