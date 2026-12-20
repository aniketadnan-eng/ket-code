"use strict";

/**
 * Shell runner for run_command.
 *
 * Why not child_process.exec: its `timeout` kills only the shell, so on Windows a
 * `npm test` / `node server.js` child keeps running as an orphan. This runner
 *  - kills the WHOLE process tree on timeout or Stop (taskkill /T /F on Windows,
 *    process-group SIGKILL elsewhere),
 *  - accepts an AbortSignal so Stop reaches a running command at once,
 *  - caps buffered output instead of failing with ERR_CHILD_PROCESS_STDIO_MAXBUFFER,
 *  - returns the same result shape as formatCommandResult (plus `aborted`).
 */

const { spawn } = require("node:child_process");
const { formatCommandResult } = require("../command-result.cjs");

const DEFAULT_TIMEOUT_MS = 120000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 600000;
const MAX_BUFFER_CHARS = 4_000_000;

function clampTimeout(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n)));
}

function killTree(child, done) {
  const finish = () => { if (typeof done === "function") done(); };
  if (!child || !child.pid) { finish(); return; }
  if (process.platform === "win32") {
    // Let taskkill kill the tree first. Killing the shell before it can list the
    // children leaves them alive and holding the output pipes open.
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      try { child.kill(); } catch { /* already gone */ }
      finish();
    };
    try {
      const k = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      k.on("error", end);
      k.on("close", end);
      const guard = setTimeout(end, 3000);
      if (guard.unref) guard.unref();
    } catch { end(); }
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
  finish();
}

/**
 * @param {string} command
 * @param {{cwd?:string, timeoutMs?:number, signal?:AbortSignal, maxBuffer?:number, env?:object}} [opts]
 * @returns {Promise<object>} formatCommandResult-shaped result
 */
function runShell(command, opts = {}) {
  const timeoutMs = clampTimeout(opts.timeoutMs);
  const maxBuffer = Number(opts.maxBuffer) > 0 ? Number(opts.maxBuffer) : MAX_BUFFER_CHARS;
  const { signal } = opts;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      const err = Object.assign(new Error("Command aborted before it started"), { killed: true, signal: "SIGKILL" });
      resolve({ ...formatCommandResult(err, "", "", { raw: true }), aborted: true, status: "aborted" });
      return;
    }

    let stdout = "";
    let stderr = "";
    let outTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let child;

    try {
      child = spawn(command, {
        cwd: opts.cwd,
        shell: true,
        windowsHide: true,
        detached: process.platform !== "win32", // own process group so killTree can reach children
        env: opts.env || process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolve(formatCommandResult(Object.assign(new Error(String(e?.message || e)), { code: 1 }), "", "", { raw: true }));
      return;
    }

    const take = (cur, chunk) => {
      if (outTruncated || cur.length >= maxBuffer) { outTruncated = true; return cur; }
      const s = chunk.toString("utf8");
      if (cur.length + s.length > maxBuffer) { outTruncated = true; return cur + s.slice(0, maxBuffer - cur.length); }
      return cur + s;
    };
    child.stdout.on("data", (c) => { stdout = take(stdout, c); });
    child.stderr.on("data", (c) => { stderr = take(stderr, c); });

    const killAndSettle = () => killTree(child, () => { if (!settled) finish(null, "SIGKILL", null); });
    const timer = setTimeout(() => { timedOut = true; killAndSettle(); }, timeoutMs);
    const onAbort = () => { aborted = true; killAndSettle(); };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const finish = (code, sig, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      let err = null;
      if (spawnError) {
        err = Object.assign(new Error(String(spawnError.message || spawnError)), { code: 1 });
      } else if (timedOut) {
        err = Object.assign(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s and its process tree was killed`), { killed: true, signal: "SIGTERM" });
      } else if (aborted) {
        err = Object.assign(new Error("Command stopped by the user and its process tree was killed"), { killed: true, signal: "SIGKILL" });
      } else if (code !== 0) {
        err = Object.assign(new Error(`Command failed with exit code ${code ?? "?"}${sig ? ` (${sig})` : ""}`), {
          code: Number.isInteger(code) ? code : undefined,
          signal: sig || null,
        });
      }
      const res = formatCommandResult(err, stdout, stderr, { raw: true });
      if (timedOut) res.timedOut = true;
      if (aborted) { res.aborted = true; res.status = "aborted"; }
      if (outTruncated) res.outputTruncated = true;
      try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* ignore */ }
      resolve(res);
    };

    child.on("error", (e) => finish(1, null, e));
    child.on("close", (code, sig) => finish(code, sig, null));
  });
}

module.exports = { runShell, killTree, clampTimeout, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS };
