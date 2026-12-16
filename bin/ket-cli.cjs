#!/usr/bin/env node
// KetCode V6.0 - PATCH 5: headless CLI — `node bin\ket-cli.cjs "your task"`.
// Runs the autonomous plan -> act -> verify loop without the Electron UI.
// Guardrails: cloud workers are UNTRUSTED and are only configured via the KET_CLOUD_PROVIDERS
// env var (JSON array); this CLI never reads or writes %APPDATA%\KetCode, never spawns or
// kills Electron/PolyStrata processes, and the ledger stays inside <rootDir>\.ket\.
// With no cloud providers configured everything runs on the deterministic local path
// (`node --check` gate + local fallback plan) — the local source of truth.
"use strict";
const path = require("node:path");
const { runAutonomousTask } = require("../electron/autonomous.cjs");

function usage() {
  return [
    "KetCode V6 headless CLI",
    "",
    "Usage: node bin\\ket-cli.cjs \"your task\" [options]",
    "",
    "Options:",
    "  --root <dir>        project root (default: current directory)",
    "  --max-steps <n>     bounded loop cap (default: 20)",
    "  --retries <n>       max attempts per step (default: 3)",
    "  --json              print the full result as JSON",
    "  -h, --help          show this help",
    "",
    "Env: KET_CLOUD_PROVIDERS = JSON array of { id, name, url, protocol, model, apiKey }",
    "     (untrusted cloud workers; without it the run is fully deterministic/local).",
  ].join("\n");
}

function parseNonNegInt(raw, flag, out) {
  if (raw === undefined || raw === "") { out.error = `missing value for ${flag}`; return null; }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) { out.error = `invalid value "${raw}" for ${flag}`; return null; }
  return Math.floor(n);
}

function parseArgs(argv) {
  const out = { goalParts: [], root: null, maxSteps: null, retries: null, json: false, help: false, error: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "--root" || a === "-C") {
      if (argv[i + 1] === undefined) out.error = `missing value for ${a}`;
      else { out.root = argv[i + 1]; i += 1; }
    } else if (a === "--max-steps") {
      out.maxSteps = parseNonNegInt(argv[i + 1], a, out);
      if (argv[i + 1] !== undefined) i += 1;
    } else if (a === "--retries") {
      out.retries = parseNonNegInt(argv[i + 1], a, out);
      if (argv[i + 1] !== undefined) i += 1;
    } else if (a === "--json") out.json = true;
    else if (a.startsWith("--")) out.error = `unknown option "${a}"`;
    else if (a.startsWith("-") && a !== "-") out.error = `unknown option "${a}"`;
    else out.goalParts.push(a);
  }
  out.goal = out.goalParts.join(" ").trim();
  return out;
}

/** Untrusted cloud workers ONLY from env — never from app data, never hardcoded. */
function cloudEntriesFromEnv() {
  const raw = process.env.KET_CLOUD_PROVIDERS;
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((e) => e && typeof e.url === "string" && e.url) : [];
  } catch { return []; } // malformed env config => deterministic local path, never a crash
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) { console.log(usage()); return 0; }
  if (args.error || !args.goal) {
    console.error(args.error ?? "error: a task goal is required");
    console.error(usage());
    return 2;
  }
  const rootDir = path.resolve(args.root ?? process.cwd());
  const result = await runAutonomousTask(args.goal, {
    rootDir,
    maxSteps: args.maxSteps ?? undefined,
    maxRetriesPerStep: args.retries ?? undefined,
    entries: cloudEntriesFromEnv(),
    onEvent: (e) => { if (!args.json) console.error(`[ket] ${e.autonomous?.note ?? ""}`); },
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`\nKET V6 AUTONOMOUS RUN - ${result.status.toUpperCase()}`);
    console.log(`plan source: ${result.planSource} | steps: ${result.summary.total} | verified: ${result.summary.verified} | failed: ${result.summary.failed} | pending: ${result.summary.pending}`);
    for (const s of result.steps) {
      console.log(`  [${s.status}] ${s.id}: ${s.description}${s.error ? ` - ${s.error}` : ""}`);
    }
    console.log(`ledger: ${result.ledgerFile}`);
  }
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => { console.error(`[ket] fatal: ${err?.message ?? err}`); process.exitCode = 1; },
  );
}

module.exports = { parseArgs, usage, cloudEntriesFromEnv, main };