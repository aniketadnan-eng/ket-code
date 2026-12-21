"use strict";

/**
 * Cheap, non-blocking post-edit syntax check (Task D).
 *   - .js / .cjs / .mjs -> node --check <file>
 *   - .py               -> python -m py_compile <file>
 *   - .ts / .tsx        -> tsc --noEmit (ONLY if tsconfig.json exists AND opts.tsc === true)
 * Never throws; returns null when no check applies, or { ok, tool, output }.
 */

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const JS_EXTS = new Set([".js", ".cjs", ".mjs"]);
const PY_EXTS = new Set([".py"]);
const TS_EXTS = new Set([".ts", ".tsx"]);

function runPostEditCheck(filePath, { projectDir = "", enableSyntax = true, enableTsc = false, timeoutMs = 8000 } = {}) {
  if (!enableSyntax && !enableTsc) return null;
  if (!filePath || !fs.existsSync(filePath)) return null;
  const ext = path.extname(filePath).toLowerCase();

  try {
    if (enableSyntax && JS_EXTS.has(ext)) {
      execFileSync(process.execPath, ["--check", filePath], {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
        windowsHide: true,
      });
      return { ok: true, tool: "node --check", output: "" };
    }

    if (enableSyntax && PY_EXTS.has(ext)) {
      const py = process.platform === "win32" ? "python" : "python3";
      execFileSync(py, ["-m", "py_compile", filePath], {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
        windowsHide: true,
      });
      return { ok: true, tool: `${py} -m py_compile`, output: "" };
    }

    if (enableTsc && TS_EXTS.has(ext)) {
      const cwd = projectDir || path.dirname(filePath);
      if (!fs.existsSync(path.join(cwd, "tsconfig.json"))) return null;
      const cmd = process.platform === "win32" ? "npx.cmd" : "npx";
      execFileSync(cmd, ["tsc", "--noEmit"], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: Math.max(timeoutMs, 15000),
        windowsHide: true,
      });
      return { ok: true, tool: "tsc --noEmit", output: "" };
    }
  } catch (err) {
    // Missing python/npx shouldn't look like a user syntax error.
    if (err && err.code === "ENOENT") return null;
    const stdout = err?.stdout ? String(err.stdout) : "";
    const stderr = err?.stderr ? String(err.stderr) : "";
    const output = (stderr || stdout || err?.message || "check failed").trim().slice(0, 1200);
    const tool = JS_EXTS.has(ext) ? "node --check" : PY_EXTS.has(ext) ? "py_compile" : "tsc --noEmit";
    return { ok: false, tool, output };
  }
  return null;
}

module.exports = { runPostEditCheck, JS_EXTS, PY_EXTS, TS_EXTS };
