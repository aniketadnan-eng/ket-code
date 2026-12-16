"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { exec } = require("node:child_process");
const { parseToolArgs } = require("./parse.cjs");
const { TOOL_SCHEMAS, validateToolArgs } = require("./schema.cjs");
const { evaluatePolicy } = require("./policy.cjs");

/**
 * Windows-safe path confinement relative to `projectDir`.
 * Normalizes drive-letter casing via `path.resolve()` and never hardcodes a root.
 */
function resolveConfinedPath(projectDir, targetPath, fullAccess = false) {
  if (!projectDir) {
    return { ok: false, error: "projectDir is required for path resolution" };
  }
  const root = path.resolve(projectDir);
  const resolved = path.resolve(root, String(targetPath || "."));

  if (fullAccess === true) {
    return { ok: true, resolved };
  }

  const isWin = process.platform === "win32";
  const normRoot = isWin ? root.toLowerCase() : root;
  const normTarget = isWin ? resolved.toLowerCase() : resolved;

  if (normTarget === normRoot || normTarget.startsWith(normRoot + path.sep)) {
    return { ok: true, resolved };
  }

  return {
    ok: false,
    error: `Path '${targetPath}' escapes projectDir '${root}'`,
  };
}

/**
 * Exact unique `old_string` -> `new_string` replacement.
 * Fails cleanly on 0 or ambiguous (>1) matches unless `replace_all: true`.
 */
function executeEditFile(resolvedPath, { old_string, new_string, replace_all = false }) {
  if (!fs.existsSync(resolvedPath)) {
    return { ok: false, error: `File not found: ${resolvedPath}` };
  }
  const content = fs.readFileSync(resolvedPath, "utf8");
  const count = content.split(old_string).length - 1;

  if (count === 0) {
    return { ok: false, error: "old_string not found in file" };
  }
  if (count > 1 && !replace_all) {
    return {
      ok: false,
      error: `old_string matched ${count} times (ambiguous). Provide more context or set replace_all: true`,
    };
  }

  const updated = replace_all
    ? content.split(old_string).join(new_string)
    : content.replace(old_string, () => new_string);

  fs.writeFileSync(resolvedPath, updated, "utf8");
  return { ok: true, path: resolvedPath, replacements: replace_all ? count : 1 };
}

function executeWriteFile(resolvedPath, { content }) {
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  fs.writeFileSync(resolvedPath, content, "utf8");
  return { ok: true, path: resolvedPath, bytes: Buffer.byteLength(content, "utf8") };
}

function executeReadFile(resolvedPath, { start_line, end_line }) {
  if (!fs.existsSync(resolvedPath)) {
    return { ok: false, error: `File not found: ${resolvedPath}` };
  }
  const raw = fs.readFileSync(resolvedPath, "utf8");
  if (start_line || end_line) {
    const lines = raw.split(/\r?\n/);
    const s = Math.max(1, Number(start_line) || 1);
    const e = Math.min(lines.length, Number(end_line) || lines.length);
    return { ok: true, content: lines.slice(s - 1, e).join("\n"), start_line: s, end_line: e };
  }
  return { ok: true, content: raw };
}

function executeListDir(resolvedPath) {
  if (!fs.existsSync(resolvedPath)) {
    return { ok: false, error: `Directory not found: ${resolvedPath}` };
  }
  const entries = fs.readdirSync(resolvedPath, { withFileTypes: true }).map((d) => ({
    name: d.name,
    type: d.isDirectory() ? "dir" : "file",
  }));
  return { ok: true, entries };
}

function executeRunCommand(command, cwd) {
  return new Promise((resolve) => {
    exec(command, { cwd, windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve({
          ok: false,
          code: err.code ?? 1,
          stdout: String(stdout || ""),
          stderr: String(stderr || err.message || ""),
          error: String(err.message || "Command failed"),
        });
      } else {
        resolve({ ok: true, code: 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
      }
    });
  });
}

/**
 * Create a tool gateway bound to a turn's context.
 */
function createToolGateway({
  projectDir,
  mode = "ask",
  alwaysAllowed = [],
  fullAccess = false,
  onAsk = null,
  onRepoMapRefresh = null,
  customHandlers = {},
}) {
  async function execute(toolName, rawArgs) {
    // 1. Parse & coerce
    const parsed = parseToolArgs(rawArgs, TOOL_SCHEMAS[toolName]);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const args = parsed.args;

    // 2. Schema validation
    const valid = validateToolArgs(toolName, args);
    if (!valid.ok) {
      return { ok: false, error: valid.error };
    }

    // 3. Path confinement
    let resolvedPath = null;
    if (["read_file", "write_file", "edit_file", "list_dir"].includes(toolName)) {
      const target = args.path ?? ".";
      const confined = resolveConfinedPath(projectDir, target, fullAccess);
      if (!confined.ok) {
        return { ok: false, error: confined.error };
      }
      resolvedPath = confined.resolved;
    } else if (toolName === "run_command" && args.cwd) {
      const confined = resolveConfinedPath(projectDir, args.cwd, fullAccess);
      if (!confined.ok) {
        return { ok: false, error: confined.error };
      }
      resolvedPath = confined.resolved;
    }

    // 4. Policy check
    const policy = evaluatePolicy({ toolName, args, mode, alwaysAllowed, fullAccess });
    if (policy.decision === "deny") {
      return { ok: false, error: policy.reason || "Denied by policy" };
    }
    if (policy.decision === "ask") {
      if (typeof onAsk === "function") {
        const approved = await onAsk({ toolName, args, destructive: policy.destructive, reason: policy.reason });
        if (!approved) {
          return { ok: false, denied: true, error: policy.reason || "User declined tool execution" };
        }
      } else {
        return { ok: false, needsApproval: true, destructive: policy.destructive, error: policy.reason };
      }
    }

    // 5. Execution
    if (typeof customHandlers[toolName] === "function") {
      const res = await customHandlers[toolName](args, { projectDir, resolvedPath });
      if ((toolName === "edit_file" || toolName === "write_file") && res?.ok && typeof onRepoMapRefresh === "function") {
        await onRepoMapRefresh(resolvedPath);
      }
      return res;
    }

    let result;
    if (toolName === "edit_file") {
      result = executeEditFile(resolvedPath, args);
      if (result.ok && typeof onRepoMapRefresh === "function") {
        await onRepoMapRefresh(resolvedPath);
      }
    } else if (toolName === "write_file") {
      result = executeWriteFile(resolvedPath, args);
      if (result.ok && typeof onRepoMapRefresh === "function") {
        await onRepoMapRefresh(resolvedPath);
      }
    } else if (toolName === "read_file") {
      result = executeReadFile(resolvedPath, args);
    } else if (toolName === "list_dir") {
      result = executeListDir(resolvedPath);
    } else if (toolName === "run_command") {
      result = await executeRunCommand(args.command, resolvedPath || path.resolve(projectDir));
    } else {
      result = { ok: false, error: `Unknown tool: ${toolName}` };
    }

    return result;
  }

  return { execute };
}

module.exports = {
  createToolGateway,
  resolveConfinedPath,
  executeEditFile,
};
