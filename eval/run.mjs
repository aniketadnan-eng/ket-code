#!/usr/bin/env node
/**
 * Ket Code Evaluation Harness (Task F)
 *
 * Usage:
 *   node eval/run.mjs --mock
 *   node eval/run.mjs --mode hybrid --config path/to/models.json
 *   node eval/run.mjs --mode local  --config path/to/models.json
 *   node eval/run.mjs --mode cloud  --config path/to/models.json
 *
 * Config JSON shape (never commit real keys):
 * {
 *   "local": { "name": "Local", "url": "http://127.0.0.1:8080/v1/chat/completions", "model": "qwen3.5-35b-a3b", "local": true },
 *   "cloud": { "name": "Cloud", "url": "http://127.0.0.1:20128/v1/chat/completions", "model": "qwen3.8-27b", "apiKey": "", "local": false }
 * }
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { runTurn } = require("../electron/engine/index.cjs");
const { createLiveAdapters } = require("../electron/engine/adapters.cjs");
const { createCloudHealth } = require("../electron/engine/cloud-reliability.cjs");

const EVAL_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const TASKS_DIR = path.join(EVAL_DIR, "tasks");
const RESULTS_DIR = path.join(EVAL_DIR, "results");

function parseArgs(argv) {
  const out = { mode: "hybrid", config: "", mock: false, only: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--mock") out.mock = true;
    else if (a === "--mode" && argv[i + 1]) out.mode = String(argv[++i]).toLowerCase();
    else if (a === "--config" && argv[i + 1]) out.config = String(argv[++i]);
    else if (a === "--only" && argv[i + 1]) out.only = String(argv[++i]);
  }
  return out;
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === "task.json") continue;
    const sp = path.join(src, e.name);
    const dp = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(sp, dp);
    else fs.copyFileSync(sp, dp);
  }
}

function loadTasks(only) {
  const dirs = fs.readdirSync(TASKS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const tasks = [];
  for (const name of dirs) {
    if (only && !name.includes(only)) continue;
    const taskPath = path.join(TASKS_DIR, name, "task.json");
    if (!fs.existsSync(taskPath)) continue;
    const meta = JSON.parse(fs.readFileSync(taskPath, "utf8"));
    tasks.push({ slug: name, dir: path.join(TASKS_DIR, name), ...meta });
  }
  return tasks;
}

function makeMockCaller(task) {
  const script = Array.isArray(task.mockScript) ? task.mockScript : [];
  let idx = 0;
  return async function mockCallModel() {
    const step = script[idx++];
    if (!step) {
      return {
        text: task.mockFinalText || "Done.",
        toolCalls: [],
        usage: { prompt_tokens: 120, completion_tokens: 24 },
      };
    }
    return {
      text: step.text || "",
      toolCalls: Array.isArray(step.toolCalls) ? step.toolCalls : [],
      usage: step.usage || { prompt_tokens: 120, completion_tokens: 30 },
    };
  };
}

function evaluateCheck(task, ws, turnRes) {
  const check = task.check || {};
  try {
    if (check.type === "cmd") {
      const out = execSync(check.command, { cwd: ws, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
      if (check.includes && !out.includes(check.includes)) {
        return { ok: false, reason: `stdout missing "${check.includes}"` };
      }
      return { ok: true, reason: "cmd ok" };
    }
    if (check.type === "fileContains") {
      const content = fs.readFileSync(path.join(ws, check.file), "utf8");
      for (const s of Array.isArray(check.all) ? check.all : [check.includes].filter(Boolean)) {
        if (!content.includes(s)) return { ok: false, reason: `${check.file} missing "${s}"` };
      }
      for (const s of Array.isArray(check.none) ? check.none : []) {
        if (content.includes(s)) return { ok: false, reason: `${check.file} still contains "${s}"` };
      }
      return { ok: true, reason: "file ok" };
    }
    if (check.type === "replyContains") {
      const text = String(turnRes?.text || "");
      for (const s of Array.isArray(check.all) ? check.all : [check.includes].filter(Boolean)) {
        if (!text.toLowerCase().includes(String(s).toLowerCase())) {
          return { ok: false, reason: `reply missing "${s}"` };
        }
      }
      return { ok: true, reason: "reply ok" };
    }
    return { ok: turnRes?.ok !== false, reason: "default ok" };
  } catch (err) {
    return { ok: false, reason: String(err?.stderr || err?.message || err).trim().slice(0, 180) };
  }
}

async function runOne(task, opts, cfg) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), `ket-eval-${task.slug}-`));
  const started = Date.now();
  let fallbacks = 0;
  let lastTier = "";
  let promptTokens = 0;
  let completionTokens = 0;
  try {
    copyDir(task.dir, ws);
    const strategy = opts.mode === "local" ? "local-first" : opts.mode === "cloud" ? "cloud-first" : "auto";
    const settings = {
      fullAccess: true,
      pipeline: { strategy, maxSteps: 12, maxTokens: 2048 },
      agent: { postEditCheck: false },
      skills: { enabled: false },
    };
    const onEvent = (ev) => {
      if (ev?.fallbackFrom) fallbacks += 1;
      if (ev?.tier) lastTier = typeof ev.tier === "string" ? ev.tier : ev.tier.id || lastTier;
    };
    // Count usage from each model reply. Events do not carry usage in the adapter path.
    const countUsage = (r) => {
      const u = r?.usage || r?.raw?.usage || null;
      if (u) {
        promptTokens += Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0;
        completionTokens += Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
      }
      return r;
    };
    let turnRes;
    if (opts.mock) {
      const rawMockCall = makeMockCaller(task);
      const mockCall = async (...a) => countUsage(await rawMockCall(...a));
      const localEntry = { id: "local", name: "Mock Local", url: "http://127.0.0.1:8080/v1", model: "mock-local", local: true };
      const cloudEntry = { id: "cloud", name: "Mock Cloud", url: "https://mock.cloud/v1", model: "mock-cloud", local: false };
      const entries = opts.mode === "local" ? [localEntry] : opts.mode === "cloud" ? [cloudEntry] : [cloudEntry, localEntry];
      turnRes = await runTurn({
        userText: task.prompt,
        history: Array.isArray(task.history) ? task.history : [],
        mode: "auto",
        projectDir: ws,
        entries,
        settings,
        strategy,
        cloudHealth: createCloudHealth(),
        callModel: mockCall,
        makeCaller: () => mockCall,
        ctx: {
          projectDir: ws,
          roleEntry: (r) =>
            (opts.mode === "local"
              ? { local: localEntry }
              : opts.mode === "cloud"
                ? { coder: cloudEntry, chat: cloudEntry }
                : { coder: cloudEntry, chat: localEntry, local: localEntry })[r] || null,
        },
        onEvent,
      });
    } else {
      const entries = [];
      if (opts.mode !== "local" && cfg.cloud?.url && cfg.cloud?.model) entries.push({ ...cfg.cloud, local: false });
      if (opts.mode !== "cloud" && cfg.local?.url && cfg.local?.model) entries.push({ ...cfg.local, local: true });
      if (!entries.length) throw new Error(`No model entries configured for mode "${opts.mode}"`);
      const adapters = createLiveAdapters({ entries, settings, ctx: { projectDir: ws }, onEvent });
      const roleEntries = {};
      if (cfg.cloud?.url && cfg.cloud?.model && opts.mode !== "local") roleEntries.coder = { ...cfg.cloud, local: false };
      if (cfg.local?.url && cfg.local?.model && opts.mode !== "cloud") roleEntries.local = { ...cfg.local, local: true };
      const liveCall = async (...a) => countUsage(await adapters.callModel(...a));
      const liveMake = (...a) => {
        const fn = adapters.makeCaller(...a);
        return async (...p) => countUsage(await fn(...p));
      };
      turnRes = await runTurn({
        userText: task.prompt,
        history: Array.isArray(task.history) ? task.history : [],
        mode: "auto",
        projectDir: ws,
        entries,
        settings,
        strategy,
        cloudHealth: createCloudHealth(),
        callModel: liveCall,
        makeCaller: liveMake,
        ctx: { projectDir: ws, roleEntry: (r) => roleEntries[r] || null },
        onEvent,
      });
    }
    const check = evaluateCheck(task, ws, turnRes);
    return {
      slug: task.slug,
      pass: check.ok,
      reason: check.reason,
      steps: turnRes?.steps ?? 0,
      tokens: promptTokens + completionTokens,
      wallMs: Date.now() - started,
      tier: turnRes?.tier || lastTier || "unknown",
      fallbacks,
    };
  } catch (err) {
    return {
      slug: task.slug,
      pass: false,
      reason: String(err?.message || err).slice(0, 180),
      steps: 0,
      tokens: promptTokens + completionTokens,
      wallMs: Date.now() - started,
      tier: lastTier || "error",
      fallbacks,
    };
  } finally {
    try { fs.rmSync(ws, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.mock && !opts.config) {
    console.error("Usage: node eval/run.mjs --mock OR --mode local|cloud|hybrid --config <path>");
    process.exit(1);
  }
  const cfg = opts.config ? JSON.parse(fs.readFileSync(path.resolve(opts.config), "utf8")) : {};
  const tasks = loadTasks(opts.only);
  const rows = [];
  for (const task of tasks) {
    rows.push(await runOne(task, opts, cfg));
  }
  const passed = rows.filter((r) => r.pass).length;
  console.log(`\nEval results (${opts.mock ? "mock" : "live"}, mode=${opts.mode}): ${passed}/${rows.length} passed\n`);
  console.log("Task".padEnd(28) + "Pass  Steps  Tokens  TimeMs  Tier     Fallbacks  Note");
  console.log("-".repeat(96));
  for (const r of rows) {
    console.log(
      r.slug.padEnd(28) +
      (r.pass ? "PASS  " : "FAIL  ") +
      String(r.steps).padStart(5) + "  " +
      String(r.tokens).padStart(6) + "  " +
      String(r.wallMs).padStart(6) + "  " +
      String(r.tier).padEnd(8) + " " +
      String(r.fallbacks).padStart(9) + "  " +
      r.reason
    );
  }
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = path.join(RESULTS_DIR, `${stamp}.json`);
  fs.writeFileSync(outPath, JSON.stringify({ mode: opts.mode, mock: opts.mock, passed, total: rows.length, rows }, null, 2));
  console.log(`\nSaved JSON: ${outPath}`);
  if (passed !== rows.length) process.exitCode = 1;
}

main();
