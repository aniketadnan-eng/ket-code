"use strict";

const fs = require("node:fs");
const { execSync } = require("node:child_process");
const { resolveConfinedPath } = require("./tool-gateway.cjs");
const { tryParseJson } = require("./parse.cjs");

const ALLOWED_SERVICES = ["gemini", "chatgpt", "zai", "deepseek", "copilot"];
const MAX_FILE_SLICE_CHARS = 3000;
const MAX_DIFF_CHARS = 3000;

function readGitDiff(projectDir) {
  try {
    const diff = execSync("git diff --no-color", {
      cwd: projectDir,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    return String(diff || "").slice(0, MAX_DIFF_CHARS);
  } catch {
    return "";
  }
}

function bundleFiles(projectDir, rawFiles, fullAccess = false) {
  let files = tryParseJson(rawFiles);
  if (!Array.isArray(files)) files = [];

  const bundled = [];
  for (const f of files) {
    const filePath = typeof f === "string" ? f : f?.path || f?.file;
    if (!filePath) continue;
    const confined = resolveConfinedPath(projectDir, filePath, fullAccess);
    if (!confined.ok || !fs.existsSync(confined.resolved)) continue;
    try {
      const content = fs.readFileSync(confined.resolved, "utf8").slice(0, MAX_FILE_SLICE_CHARS);
      bundled.push({ path: filePath, content });
    } catch {
      // ignore unreadable file
    }
  }
  return bundled;
}

/**
 * Bulletproof Frontier Web AI (`web_consult`) for Engine v2.
 * - Coerces stringified `files` arrays and auto-reads bounded slices + `git diff` (B3).
 * - Retries as plain-text consult if structured code-review mode fails.
 * - Includes `copilot` in ALLOWED_SERVICES (B11).
 * - Emits `{ tier: { id: "frontier", label: "Frontier Web AI", model: serviceName } }`.
 */
async function consultFrontier({
  args = {},
  projectDir = process.cwd(),
  fullAccess = false,
  askWeb,
  onEvent = () => {},
}) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const requestedService = String(args.service || "gemini").toLowerCase();
  const serviceName = ALLOWED_SERVICES.includes(requestedService) ? requestedService : "gemini";

  emit({ tier: { id: "frontier", label: "Frontier Web AI", model: serviceName } });

  if (typeof askWeb !== "function") {
    return { ok: false, service: serviceName, error: "Frontier web consult handler not configured" };
  }

  const question = String(args.question || "").trim();
  if (!question) {
    return { ok: false, service: serviceName, error: "Question is required for web_consult" };
  }

  const bundledFiles = bundleFiles(projectDir, args.files, fullAccess);
  const diff = readGitDiff(projectDir);
  const errorTrace = String(args.error_trace || "").slice(0, 2000);

  // First attempt: structured consult
  try {
    const res = await askWeb({
      service: serviceName,
      question,
      files: bundledFiles,
      diff,
      errorTrace,
      mode: "structured",
    });
    if (res && res.ok !== false) {
      return { ok: true, service: res.service || serviceName, answer: res.answer || res.text || "" };
    }
  } catch {
    // fall through to plain-text fallback
  }

  // Guaranteed fallback: plain-text consult with inline context
  const parts = [question];
  if (errorTrace) parts.push(`\nError trace:\n${errorTrace}`);
  if (diff) parts.push(`\nGit diff:\n${diff}`);
  for (const bf of bundledFiles) {
    parts.push(`\n--- ${bf.path} ---\n${bf.content}`);
  }

  try {
    const fallbackRes = await askWeb({
      service: serviceName,
      question: parts.join("\n"),
      mode: "plain",
    });
    if (fallbackRes && fallbackRes.ok !== false) {
      return {
        ok: true,
        service: fallbackRes.service || serviceName,
        answer: fallbackRes.answer || fallbackRes.text || "",
        fallback: "plain",
      };
    }
    return {
      ok: false,
      service: serviceName,
      error: fallbackRes?.error || fallbackRes?.reason || "Frontier web consult failed",
    };
  } catch (err) {
    return { ok: false, service: serviceName, error: String(err?.message || err) };
  }
}

module.exports = { consultFrontier, ALLOWED_SERVICES, bundleFiles };
