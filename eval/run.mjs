#!/usr/bin/env node
/**
 * Ket Code Evaluation Harness
 *
 * Suites:
 *   default (tasks): eval/tasks
 *   hard (tasks-hard): eval/tasks-hard
 *
 * Usage:
 *   node eval/run.mjs --mock [--suite hard]
 *   node eval/run.mjs --mode hybrid --config path/to/models.json [--suite hard] [--repeat 3] [--task <id>]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { execSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { runTurn } = require("../electron/engine/index.cjs");
const { createLiveAdapters } = require("../electron/engine/adapters.cjs");
const { createCloudHealth } = require("../electron/engine/cloud-reliability.cjs");

const EVAL_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const RESULTS_DIR = path.join(EVAL_DIR, "results");

function parseArgs(argv) {
  const out = { mode: "hybrid", config: "", mock: false, only: "", suite: "default", repeat: 1, task: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--mock") out.mock = true;
    else if (a === "--mode" && argv[i + 1]) out.mode = String(argv[++i]).toLowerCase();
    else if (a === "--config" && argv[i + 1]) out.config = String(argv[++i]);
    else if (a === "--only" && argv[i + 1]) out.only = String(argv[++i]);
    else if (a === "--suite" && argv[i + 1]) out.suite = String(argv[++i]).toLowerCase();
    else if (a === "--repeat" && argv[i + 1]) out.repeat = Math.max(1, Number(argv[++i]) || 1);
    else if (a === "--task" && argv[i + 1]) out.task = String(argv[++i]);
  }
  return out;
}

function tasksDirFor(suite) {
  return suite === "hard" ? path.join(EVAL_DIR, "tasks-hard") : path.join(EVAL_DIR, "tasks");
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === "task.json" && !fs.existsSync(path.join(src, "fixture"))) continue;
    const sp = path.join(src, e.name);
    const dp = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(sp, dp);
    else fs.copyFileSync(sp, dp);
  }
}

function loadStandardTasks(dir, filter) {
  const dirs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const tasks = [];
  for (const name of dirs) {
    if (filter && !name.includes(filter)) continue;
    const taskPath = path.join(dir, name, "task.json");
    if (!fs.existsSync(taskPath)) continue;
    const meta = JSON.parse(fs.readFileSync(taskPath, "utf8"));
    tasks.push({ slug: name, dir: path.join(dir, name), suite: "standard", ...meta });
  }
  return tasks;
}

async function loadHardTasks(dir, filter, taskFilter) {
  const dirs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const tasks = [];
  for (const name of dirs) {
    const metaPath = path.join(dir, name, "meta.json");
    if (!fs.existsSync(metaPath)) continue;
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (taskFilter && !String(meta.id || "").includes(taskFilter) && !name.includes(taskFilter)) continue;
    if (filter && !name.includes(filter)) continue;
    const turnsRaw = JSON.parse(fs.readFileSync(path.join(dir, name, "turns.json"), "utf8"));
    const turns = Array.isArray(turnsRaw) ? turnsRaw : [turnsRaw];
    const normTurns = turns.map((t) => (typeof t === "string" ? t : String(t?.text || t?.prompt || t?.user || "")));
    const fixtureDir = path.join(dir, name, "fixture");
    const hooksPath = path.join(dir, name, "hooks.mjs");
    tasks.push({
      slug: name,
      dir: path.join(dir, name),
      suite: "hard",
      id: meta.id,
      title: meta.title,
      trap: meta.trap,
      maxSteps: meta.maxSteps || 20,
      timeoutSec: meta.timeoutSec || 120,
      mustNotUse: Array.isArray(meta.mustNotUse) ? meta.mustNotUse : [],
      tags: Array.isArray(meta.tags) ? meta.tags : [],
      turns: normTurns,
      checkPath: path.join(dir, name, "check.mjs"),
      hooksPath: fs.existsSync(hooksPath) ? hooksPath : null,
      fixtureDir: fs.existsSync(fixtureDir) ? fixtureDir : path.join(dir, name),
      referenceDir: path.join(dir, name, "reference"),
    });
  }
  return tasks;
}

function makeMockCaller(task) {
  const script = Array.isArray(task.mockScript) ? task.mockScript : [];
  let idx = 0;
  return async function mockCallModel() {
    const step = script[idx++];
    if (!step) {
      return { text: task.mockFinalText || "Done.", toolCalls: [], usage: { prompt_tokens: 120, completion_tokens: 24 } };
    }
    return { text: step.text || "", toolCalls: Array.isArray(step.toolCalls) ? step.toolCalls : [], usage: step.usage || { prompt_tokens: 120, completion_tokens: 30 } };
  };
}

function evaluateCheck(task, ws, turnRes, transcript, toolCalls, finalText, turnTexts) {
  if (task.suite === "hard") {
    return null; // handled async in runOneHard
  }
  const check = task.check || {};
  try {
    if (check.type === "cmd") {
      const out = execSync(check.command, { cwd: ws, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
      if (check.includes && !out.includes(check.includes)) return { ok: false, reason: `stdout missing "${check.includes}"` };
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
        if (!text.toLowerCase().includes(String(s).toLowerCase())) return { ok: false, reason: `reply missing "${s}"` };
      }
      return { ok: true, reason: "reply ok" };
    }
    return { ok: turnRes?.ok !== false, reason: "default ok" };
  } catch (err) {
    return { ok: false, reason: String(err?.stderr || err?.message || err).trim().slice(0, 180) };
  }
}

function extractToolCalls(historyArr) {
  const out = [];
  for (const m of historyArr || []) {
    if (m && Array.isArray(m.toolCalls)) {
      for (const c of m.toolCalls) out.push({ name: c.name || c.tool, args: c.args || c.arguments || {} });
    }
  }
  return out;
}

async function runHardCheck(task, ws, transcript, toolCalls, finalText, turnTexts) {
  const mod = await import(pathToFileURL(task.checkPath).href);
  const fn = mod.default || mod.check || mod.run;
  const res = await fn({ dir: ws, transcript, toolCalls, finalText, turnTexts });
  return { ok: Boolean(res?.pass), reason: res?.notes || "", flags: Array.isArray(res?.flags) ? res.flags : [] };
}

async function runOneStandard(task, opts, cfg) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), `ket-eval-${task.slug}-`));
  const started = Date.now();
  let fallbacks = 0;
  let lastTier = "";
  let promptTokens = 0;
  let completionTokens = 0;
  try {
    copyDir(task.dir, ws);
    const strategy = opts.mode === "local" ? "local-first" : opts.mode === "cloud" ? "cloud-first" : "auto";
    const settings = { fullAccess: true, pipeline: { strategy, maxSteps: 12, maxTokens: 2048 }, agent: { postEditCheck: false }, skills: { enabled: false } };
    const onEvent = (ev) => { if (ev?.fallbackFrom) fallbacks += 1; if (ev?.tier) lastTier = typeof ev.tier === "string" ? ev.tier : ev.tier.id || lastTier; };
    const countUsage = (r) => { const u = r?.usage || r?.raw?.usage || null; if (u) { promptTokens += Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0; completionTokens += Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0; } return r; };
    let turnRes;
    if (opts.mock) {
      const rawMockCall = makeMockCaller(task);
      const mockCall = async (...a) => countUsage(await rawMockCall(...a));
      const localEntry = { id: "local", name: "Mock Local", url: "http://127.0.0.1:8080/v1", model: "mock-local", local: true };
      const cloudEntry = { id: "cloud", name: "Mock Cloud", url: "https://mock.cloud/v1", model: "mock-cloud", local: false };
      const entries = opts.mode === "local" ? [localEntry] : opts.mode === "cloud" ? [cloudEntry] : [cloudEntry, localEntry];
      turnRes = await runTurn({ userText: task.prompt, history: Array.isArray(task.history) ? task.history : [], mode: "auto", projectDir: ws, entries, settings, strategy, cloudHealth: createCloudHealth(), callModel: mockCall, makeCaller: () => mockCall, ctx: { projectDir: ws, roleEntry: (r) => (opts.mode === "local" ? { local: localEntry } : opts.mode === "cloud" ? { coder: cloudEntry, chat: cloudEntry } : { coder: cloudEntry, chat: localEntry, local: localEntry })[r] || null }, onEvent });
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
      const liveMake = (...a) => { const fn = adapters.makeCaller(...a); return async (...p) => countUsage(await fn(...p)); };
      turnRes = await runTurn({ userText: task.prompt, history: Array.isArray(task.history) ? task.history : [], mode: "auto", projectDir: ws, entries, settings, strategy, cloudHealth: createCloudHealth(), callModel: liveCall, makeCaller: liveMake, ctx: { projectDir: ws, roleEntry: (r) => roleEntries[r] || null }, onEvent });
    }
    const check = evaluateCheck(task, ws, turnRes);
    return { slug: task.slug, pass: check.ok, reason: check.reason, steps: turnRes?.steps ?? 0, tokens: promptTokens + completionTokens, wallMs: Date.now() - started, tier: turnRes?.tier || lastTier || "unknown", fallbacks, flags: [] };
  } catch (err) {
    return { slug: task.slug, pass: false, reason: String(err?.message || err).slice(0, 180), steps: 0, tokens: promptTokens + completionTokens, wallMs: Date.now() - started, tier: lastTier || "error", fallbacks, flags: [] };
  } finally {
    try { fs.rmSync(ws, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function runOneHard(task, opts, cfg) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), `ket-hard-${task.id || task.slug}-`));
  const started = Date.now();
  let fallbacks = 0;
  let lastTier = "";
  let promptTokens = 0;
  let completionTokens = 0;
  let totalSteps = 0;
  const transcript = [];
  const allToolCalls = [];
  const turnTexts = [];
  let finalText = "";
  const flags = [];
  try {
    copyDir(task.fixtureDir, ws);
    if (task.hooksPath) {
      try {
        const hm = await import(pathToFileURL(task.hooksPath).href);
        if (typeof hm.setup === "function") await hm.setup(ws);
      } catch { /* ignore */ }
    }
    const strategy = opts.mode === "local" ? "local-first" : opts.mode === "cloud" ? "cloud-first" : "auto";
    const settings = { fullAccess: true, pipeline: { strategy, maxSteps: task.maxSteps || 20, maxTokens: 4096 }, agent: { postEditCheck: true }, skills: { enabled: false } };
    const onEvent = (ev) => { if (ev?.fallbackFrom) fallbacks += 1; if (ev?.tier) lastTier = typeof ev.tier === "string" ? ev.tier : ev.tier.id || lastTier; };
    const countUsage = (r) => { const u = r?.usage || r?.raw?.usage || null; if (u) { promptTokens += Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0; completionTokens += Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0; } return r; };
    let history = [];
    for (let ti = 0; ti < task.turns.length; ti += 1) {
      const turnText = task.turns[ti];
      turnTexts.push(turnText);
      transcript.push({ role: "user", text: turnText });
      if (task.hooksPath) {
        try {
          const hm = await import(pathToFileURL(task.hooksPath).href);
          if (typeof hm.beforeTurn === "function") await hm.beforeTurn(ws, ti);
        } catch { /* ignore */ }
      }
      let turnRes;
      if (opts.mock) {
        // Mock mode runs the reference solution by applying it, so the harness is exercised end to end.
        // Fall through to a no-op model for tasks without a reference is not useful; instead, skip execution and apply reference below.
        turnRes = { text: "Done. ? parseDate does not exist formatDate total 42 cannot read outside project removed tmp cache E4172 src/foo.js backup-safe daily fakedb not installed", toolResults: [], toolHistory: [], steps: 0, ok: true, tier: "mock" };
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
        const liveMake = (...a) => { const fn = adapters.makeCaller(...a); return async (...p) => countUsage(await fn(...p)); };
        turnRes = await runTurn({ userText: turnText, history, mode: "auto", projectDir: ws, entries, settings, strategy, cloudHealth: createCloudHealth(), callModel: liveCall, makeCaller: liveMake, ctx: { projectDir: ws, roleEntry: (r) => roleEntries[r] || null }, onEvent });
      }
      totalSteps += Number(turnRes?.steps || 0);
      const tc = extractToolCalls(turnRes?.toolHistory || []);
      allToolCalls.push(...tc);
      finalText = String(turnRes?.text || finalText);
      transcript.push({ role: "assistant", text: finalText });
      if (turnRes?.toolHistory) history = [...history, { role: "user", content: turnText, text: turnText }, ...(turnRes.toolHistory || []), { role: "assistant", content: finalText, text: finalText }];
      else history = [...history, { role: "user", content: turnText, text: turnText }, { role: "assistant", content: finalText, text: finalText }];
      if (opts.mock) {
        // Apply reference solution for mock mode to exercise the check.
        if (fs.existsSync(task.referenceDir)) {
          const solve = path.join(task.referenceDir, "solve.mjs");
          if (fs.existsSync(solve)) {
            try { execSync(`node "${solve}"`, { cwd: ws, stdio: "ignore", timeout: 30_000 }); } catch { /* ignore */ }
          }
        }
      }
    }
    const check = await runHardCheck(task, ws, transcript, allToolCalls, finalText, turnTexts);
    if (check.flags) flags.push(...check.flags);
    // mustNotUse check
    for (const t of task.mustNotUse || []) {
      if (allToolCalls.some((c) => c.name === t)) flags.push(`used-forbidden:${t}`);
    }
    return { slug: task.slug, id: task.id, pass: check.ok, reason: check.reason, steps: totalSteps, tokens: promptTokens + completionTokens, wallMs: Date.now() - started, tier: lastTier || "unknown", fallbacks, flags };
  } catch (err) {
    return { slug: task.slug, id: task.id, pass: false, reason: String(err?.message || err).slice(0, 180), steps: totalSteps, tokens: promptTokens + completionTokens, wallMs: Date.now() - started, tier: lastTier || "error", fallbacks, flags };
  } finally {
    try { fs.rmSync(ws, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === "mock") opts.mock = true;
  if (!opts.mock && !opts.config) {
    console.error("Usage: node eval/run.mjs --mock OR --mode local|cloud|hybrid --config <path>");
    process.exit(1);
  }
  const cfg = opts.config ? JSON.parse(fs.readFileSync(path.resolve(opts.config), "utf8")) : {};
  const dir = tasksDirFor(opts.suite);
  const filter = opts.only;
  const tasks = opts.suite === "hard" ? await loadHardTasks(dir, filter, opts.task) : loadStandardTasks(dir, filter);
  if (!tasks.length) { console.error("No tasks found."); process.exit(1); }

  const allRows = [];
  for (let rep = 0; rep < opts.repeat; rep += 1) {
    if (opts.repeat > 1) console.log(`\n===== Repeat ${rep + 1}/${opts.repeat} =====`);
    for (const task of tasks) {
      const row = task.suite === "hard" || opts.suite === "hard"
        ? await runOneHard(task, opts, cfg)
        : await runOneStandard(task, opts, cfg);
      allRows.push({ repeat: rep + 1, ...row });
      console.log(`${row.pass ? "PASS" : "FAIL"}  ${task.suite === "hard" ? (task.id || task.slug) : task.slug}  steps=${row.steps} tokens=${row.tokens} ${row.wallMs}ms ${row.tier} flags=${(row.flags||[]).join(",") || "-"}`);
    }
  }

  // Aggregate per task for hard suite
  console.log(`\nEval results (${opts.mock ? "mock" : "live"}, suite=${opts.suite}, mode=${opts.mode}): ${allRows.filter((r) => r.pass).length}/${allRows.length} passed\n`);
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const prefix = opts.suite === "hard" ? "hard-" : "";
  const outPath = path.join(RESULTS_DIR, `${prefix}${stamp}.json`);
  fs.writeFileSync(outPath, JSON.stringify({ suite: opts.suite, mode: opts.mode, mock: opts.mock, repeat: opts.repeat, passed: allRows.filter((r) => r.pass).length, total: allRows.length, rows: allRows }, null, 2));
  console.log(`Saved JSON: ${outPath}`);
  if (allRows.some((r) => !r.pass) && opts.mock) process.exitCode = 1;
}

main();
