// KetCode V5 — power actions. Sleep / hibernate / shutdown / restart / lock, each with a
// countdown and Cancel in the UI. The OS command runs from here, never silently: the caller
// shows the countdown card first, and POWER_DRY_RUN=1 (tests) only reports the command.
const { exec } = require("node:child_process");
const { clamp } = require("./util.cjs");

const ACTIONS = {
  sleep: { label: "Sleep", cmd: () => "rundll32.exe powrprof.dll,SetSuspendState 0,1,0", cancellable: false, usesCountdown: true },
  hibernate: { label: "Hibernate", cmd: () => "shutdown /h", cancellable: false, usesCountdown: true },
  shutdown: { label: "Shut down", cmd: ({ sec }) => `shutdown /s /t ${sec}`, cancelCmd: "shutdown /a", cancellable: true, usesCountdown: false },
  restart: { label: "Restart", cmd: ({ sec }) => `shutdown /r /t ${sec}`, cancelCmd: "shutdown /a", cancellable: true, usesCountdown: false },
  lock: { label: "Lock", cmd: () => "rundll32.exe user32.dll,LockWorkStation", cancellable: false, usesCountdown: false },
};

function isDryRun({ dryRun } = {}) {
  return dryRun === true || process.env.POWER_DRY_RUN === "1";
}

function runCmd(cmd, timeoutMs = 10000) {
  return new Promise((resolve) => {
    exec(cmd, { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ ok: !err, error: err ? String(stderr || err.message).trim().slice(0, 200) : "", stdout: String(stdout ?? "").trim() });
    });
  });
}

/** Executes a power action. `dryRun` (or POWER_DRY_RUN=1) reports without running. */
async function execute(action, { sec = 60, dryRun = false, run = runCmd } = {}) {
  const spec = ACTIONS[action];
  if (!spec) return { ok: false, error: `Unknown power action "${action}"` };
  const args = { sec: clamp(Math.round(sec) || 60, 10, 3600) };
  const command = spec.cmd(args);
  if (isDryRun({ dryRun })) return { ok: true, dryRun: true, action, command, label: spec.label, sec: args.sec };
  const r = await run(command);
  return { ...r, action, command, label: spec.label };
}

/** Cancels a pending shutdown/restart countdown. Harmless if nothing is pending. */
async function cancel({ dryRun = false, run = runCmd } = {}) {
  if (isDryRun({ dryRun })) return { ok: true, dryRun: true, command: "shutdown /a" };
  const r = await run("shutdown /a");
  return { ...r, command: "shutdown /a" };
}

module.exports = { ACTIONS, execute, cancel, runCmd, isDryRun };
