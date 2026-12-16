"use strict";

const { exec } = require("node:child_process");
const path = require("node:path");

function defaultRunCmd(cmd, cwd) {
  return new Promise((resolve) => {
    exec(cmd, { cwd, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? err.code || 1 : 0,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
      });
    });
  });
}

async function createStagingWorktree({ repoDir, stagingDir, runCmd = defaultRunCmd } = {}) {
  const target = stagingDir || path.join(path.dirname(repoDir), ".ket-self-edit-staging");
  const res = await runCmd(`git worktree add --detach "${target}" HEAD`, repoDir);
  return { ok: res.ok, stagingDir: target, ...res };
}

async function runSelfEditGate({ stagingDir, runCmd = defaultRunCmd } = {}) {
  const steps = [
    { name: "vitest", cmd: "npx vitest run" },
    { name: "build:renderer", cmd: "npm run build:renderer" },
    { name: "smoke", cmd: "npm run smoke" },
  ];
  const results = [];
  for (const step of steps) {
    const res = await runCmd(step.cmd, stagingDir);
    results.push({ step: step.name, ok: Boolean(res?.ok), code: res?.code ?? 0 });
    if (!res?.ok) {
      return { ok: false, failedStep: step.name, results, error: res?.stderr || res?.stdout || "Gate failed" };
    }
  }
  return { ok: true, failedStep: null, results };
}

async function promoteSelfEdit({
  repoDir,
  stagingDir,
  gateResult,
  confirmed = false,
  tagName = "known-good",
  runCmd = defaultRunCmd,
} = {}) {
  if (!gateResult?.ok) {
    return { ok: false, reason: `Blocked: self-edit gate failed at ${gateResult?.failedStep || "unknown"}` };
  }
  if (!confirmed) {
    return { ok: false, reason: "Blocked: user confirmation required before promoting self-edit" };
  }
  const tagRes = await runCmd(`git tag -f ${tagName}`, repoDir);
  if (!tagRes?.ok) {
    return { ok: false, reason: `Failed to tag ${tagName}: ${tagRes?.stderr || ""}` };
  }
  return { ok: true, tagName, stagingDir };
}

async function rollbackToKnownGood({ repoDir, tagName = "known-good", runCmd = defaultRunCmd } = {}) {
  const res = await runCmd(`git reset --hard ${tagName}`, repoDir);
  return { ok: Boolean(res?.ok), tagName, ...res };
}

module.exports = {
  createStagingWorktree,
  runSelfEditGate,
  promoteSelfEdit,
  rollbackToKnownGood,
};
