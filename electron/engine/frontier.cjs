"use strict";

const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { resolveConfinedPath } = require("./tool-gateway.cjs");
const { tryParseJson } = require("./parse.cjs");

const ALLOWED_SERVICES = ["gemini", "chatgpt", "zai", "deepseek", "copilot"];
const MAX_FILE_SLICE_CHARS = 3000;
const MAX_DIFF_CHARS = 3000;

function abortedError() {
  const err = new Error("aborted");
  err.aborted = true;
  return err;
}

/** Reject at once when the turn is aborted, instead of waiting for a slow web AI. */
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortedError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function readGitDiff(projectDir) {
  try {
    const diff = execFileSync("git", ["diff", "--no-color"], {
      cwd: projectDir,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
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
  signal,
  onEvent = () => {},
}) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const requestedService = String(args.service || "gemini").toLowerCase();
  const serviceName = ALLOWED_SERVICES.includes(requestedService) ? requestedService : "gemini";

  emit({ tier: "frontier", model: serviceName });

  if (typeof askWeb !== "function") {
    return { ok: false, service: serviceName, error: "Frontier web consult handler not configured" };
  }

  const question = String(args.question || "").trim();
  if (!question) {
    return { ok: false, service: serviceName, error: "Question is required for web_consult" };
  }

  const bundledFiles = bundleFiles(projectDir, args.files, fullAccess);
  const errorTrace = String(args.error_trace || "").slice(0, 2000);

  // Fast path: a simple question with no files/trace skips structured mode's
  // guaranteed plain-text retry — one browser round-trip instead of two.
  const diff = bundledFiles.length ? readGitDiff(projectDir) : "";
  if (!bundledFiles.length && !errorTrace && !diff) {
    try {
      const res = await raceAbort(
        askWeb({ service: serviceName, question, mode: "plain", signal }),
        signal
      );
      if (res && res.ok !== false) {
        return { ok: true, service: res.service || serviceName, answer: res.answer || res.text || "" };
      }
    } catch (err) {
      if (err?.aborted || signal?.aborted) return { ok: false, aborted: true, service: serviceName, error: "aborted" };
    }
    if (signal?.aborted) return { ok: false, aborted: true, service: serviceName, error: "aborted" };
  }

  // First attempt: structured consult
  try {
    const res = await raceAbort(
      askWeb({
        service: serviceName,
        question,
        files: bundledFiles,
        diff,
        errorTrace,
        mode: "structured",
        signal,
      }),
      signal
    );
    if (signal?.aborted) return { ok: false, aborted: true, service: serviceName, error: "aborted" };
    if (res && res.ok !== false) {
      return { ok: true, service: res.service || serviceName, answer: res.answer || res.text || "" };
    }
  } catch (err) {
    if (err?.aborted || signal?.aborted) return { ok: false, aborted: true, service: serviceName, error: "aborted" };
    // fall through to plain-text fallback
  }
  if (signal?.aborted) return { ok: false, aborted: true, service: serviceName, error: "aborted" };

  // Guaranteed fallback: plain-text consult with inline context
  const parts = [question];
  if (errorTrace) parts.push(`\nError trace:\n${errorTrace}`);
  if (diff) parts.push(`\nGit diff:\n${diff}`);
  for (const bf of bundledFiles) {
    parts.push(`\n--- ${bf.path} ---\n${bf.content}`);
  }

  try {
    const fallbackRes = await raceAbort(
      askWeb({
        service: serviceName,
        question: parts.join("\n"),
        mode: "plain",
        signal,
      }),
      signal
    );
    if (signal?.aborted) return { ok: false, aborted: true, service: serviceName, error: "aborted" };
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
    if (err?.aborted || signal?.aborted) return { ok: false, aborted: true, service: serviceName, error: "aborted" };
    return { ok: false, service: serviceName, error: String(err?.message || err) };
  }
}

module.exports = { consultFrontier, ALLOWED_SERVICES, bundleFiles, readGitDiff };
