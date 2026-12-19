"use strict";

const { capToolOutput } = require("./util.cjs");
function formatCommandResult(err, stdout = "", stderr = "", { stdoutLimit = 16000, stderrLimit = 8000, raw = false } = {}) {
  const timedOut = Boolean(err?.killed && (err?.signal === "SIGTERM" || /timed? out/i.test(String(err?.message))));
  const exitCode = Number.isInteger(err?.code) ? err.code : (err ? null : 0);
  return {
    ok: !err,
    exitCode,
    exit: exitCode ?? err?.code ?? 1,
    timedOut,
    signal: err?.signal ?? null,
    ...(err ? { error: String(err.message || "Command failed") } : {}),
    stdout: raw ? String(stdout ?? "") : capToolOutput(String(stdout ?? ""), stdoutLimit),
    stderr: raw ? String(stderr ?? (err ? err.message : "")) : capToolOutput(String(stderr ?? (err ? err.message : "")), stderrLimit),
    status: timedOut ? "timed_out" : err ? "failed" : "completed",
  };
}
module.exports = { formatCommandResult };
