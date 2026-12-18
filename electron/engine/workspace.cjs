"use strict";

/**
 * Workspace snapshot (adapted from the Hermes coding-context idea): a small fact block
 * about the project, probed once and replayed so the system prompt prefix stays stable
 * for prompt caching.
 *
 * Includes: git branch, changed files (first 20), and package.json script names.
 * All commands are short-timeout and failures are silent.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { findProjectGitRoot } = require("./context-files.cjs");

const MAX_BLOCK_CHARS = 1400;
const cache = new Map(); // projectDir -> block (stable per process, like a session snapshot)

function git(dir, args) {
  try {
    return execFileSync("git", args, {
      cwd: dir,
      timeout: 1500,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function readScripts(projectDir) {
  try {
    const file = path.join(projectDir, "package.json");
    if (!fs.existsSync(file)) return "";
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    const scripts = pkg && typeof pkg.scripts === "object" ? pkg.scripts : {};
    const names = Object.keys(scripts).slice(0, 8);
    if (!names.length) return "";
    return names.map((n) => `${n}: ${String(scripts[n] || "").slice(0, 100)}`).join("; ");
  } catch {
    return "";
  }
}

function buildWorkspaceBlock(projectDir, { fresh = false } = {}) {
  if (!projectDir) return "";
  const dir = path.resolve(String(projectDir));
  if (!fresh && cache.has(dir)) return cache.get(dir);

  const lines = [];
  const gitRoot = findProjectGitRoot(dir, os.homedir());
  if (gitRoot) {
    const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (branch) lines.push(`Git branch: ${branch}`);
    const status = git(dir, ["status", "--porcelain", "-uno"]);
    if (status) {
      const changed = status.split(/\r?\n/).filter(Boolean).slice(0, 20).map((l) => l.trim());
      lines.push(`Changed files (git status): ${changed.join(", ")}${status.split(/\r?\n/).filter(Boolean).length > 20 ? ", …" : ""}`);
    }
  }
  const scripts = readScripts(dir);
  if (scripts) lines.push(`Project scripts (package.json): ${scripts}`);

  const block = lines.length
    ? `--- Workspace snapshot (taken once at start; re-run git status before relying on it) ---\n${lines.join("\n")}`.slice(0, MAX_BLOCK_CHARS)
    : "";
  cache.set(dir, block);
  return block;
}

function clearWorkspaceCache() {
  cache.clear();
}

module.exports = { buildWorkspaceBlock, clearWorkspaceCache, MAX_BLOCK_CHARS };
