"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");

const JS_EXT_RE = /\.(js|cjs|mjs)$/i;

function getGitDiff(projectDir) {
  try {
    return String(
      execFileSync("git", ["diff", "--no-color"], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }) || ""
    );
  } catch {
    return "";
  }
}

function checkJsSyntax(projectDir, filePath) {
  try {
    const resolved = path.resolve(projectDir, filePath);
    execFileSync(process.execPath, ["--check", resolved], {
      cwd: projectDir,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: "pipe",
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.stderr || err?.message || "Syntax error").trim() };
  }
}

/**
 * Tier 0 — Unified Diff Critic.
 * Runs `git diff`, `node --check` on modified JS/CJS/MJS files,
 * and optional Local Qwen diff review.
 */
async function reviewEdits({
  userText = "",
  projectDir = process.cwd(),
  editedFiles = [],
  isVerified = false,
  callLocal = null,
}) {
  const issues = [];
  const diff = editedFiles.length > 0 ? getGitDiff(projectDir) : "";

  for (const f of editedFiles) {
    if (JS_EXT_RE.test(f)) {
      const syn = checkJsSyntax(projectDir, f);
      if (!syn.ok) {
        issues.push(`Syntax error in ${f}: ${syn.error}`);
      }
    }
  }

  const diffLines = diff ? diff.split("\n").length : 0;
  const isSmallVerifiedDiff = isVerified && editedFiles.length <= 3 && diffLines <= 120;
  // Skip the extra local-LLM review on single-file edits or when syntax already
  // passes and the diff is small; it stalls the single local serial slot.
  const skipLlmReview = isVerified && (editedFiles.length <= 1 || (issues.length === 0 && diffLines <= 80));

  if (issues.length === 0 && !isSmallVerifiedDiff && !skipLlmReview && typeof callLocal === "function" && diff.trim()) {
    try {
      const res = await callLocal({
        prompt: `Review this git diff against the user request. Reply "OK" if it looks good, or list concrete bugs.\nRequest: ${userText}\nDiff:\n${diff.slice(0, 4000)}`,
      });
      const text = String(res?.text || res || "").trim();
      if (text && !/^OK\b/i.test(text)) {
        issues.push(text);
      }
    } catch {
      // Local Qwen unreachable: degrade gracefully to syntax + test verification
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    diff,
  };
}

module.exports = { reviewEdits, checkJsSyntax, getGitDiff };
