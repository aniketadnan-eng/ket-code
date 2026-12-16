"use strict";

/**
 * Live smoke test for KetCode Engine v2.
 * Reads the user's real settings.json + models.json (READ ONLY, never writes),
 * runs one real turn through engine/index.cjs using the live adapters, and prints the reply.
 *
 * Usage: node scripts/smoke-engine-v2.cjs ["whats 2+2"]
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = process.env.KETCODE_DATA_DIR || path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "KetCode");
const question = process.argv.slice(2).join(" ") || "whats 2+2";
const TIMEOUT_MS = 15000;

function decodeKey(apiKeyEnc) {
  if (!apiKeyEnc) return "";
  try {
    const text = Buffer.from(apiKeyEnc, "base64").toString("utf8");
    if (text.startsWith("plain:")) return text.slice(6);
  } catch { /* ignore */ }
  return ""; // DPAPI-encrypted keys are only decryptable inside Electron
}

function main() {
  const settingsFile = path.join(dataDir, "settings.json");
  const modelsFile = path.join(dataDir, "models.json");
  if (!fs.existsSync(settingsFile) || !fs.existsSync(modelsFile)) {
    console.log(JSON.stringify({ ok: false, error: `No KetCode data at ${dataDir}` }));
    process.exitCode = 1;
    return;
  }
  const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  const store = JSON.parse(fs.readFileSync(modelsFile, "utf8"));
  const byId = new Map((store.entries || []).map((e) => [e.id, e]));

  const pickIds = [settings.models?.pick, ...(settings.models?.fallbackOrder ?? [])].filter(Boolean);
  const entries = [];
  for (const id of pickIds) {
    const e = byId.get(id);
    if (!e) continue;
    entries.push({ ...e, apiKey: decodeKey(e.apiKeyEnc) });
  }
  if (!entries.length) {
    for (const e of store.entries || []) entries.push({ ...e, apiKey: decodeKey(e.apiKeyEnc) });
  }
  if (!entries.length) {
    console.log(JSON.stringify({ ok: false, error: "No models configured" }));
    process.exitCode = 1;
    return;
  }

  const { createLiveAdapters } = require("../electron/engine/adapters.cjs");
  const { runTurn } = require("../electron/engine/index.cjs");
  const ctl = new AbortController();
  const timer = setTimeout(() => {
    ctl.abort();
    console.log(JSON.stringify({ ok: false, error: `timeout after ${TIMEOUT_MS} ms` }));
    process.exit(2);
  }, TIMEOUT_MS);
  if (timer.unref) timer.unref();

  const settingsObj = { get: () => settings };
  const ctx = { projectDir: settings.projects?.current || process.cwd() };
  const sessionId = "smoke-" + Date.now();
  const adapters = createLiveAdapters({ entries, settings: settingsObj, ctx, sessionId, signal: ctl.signal });
  const events = [];
  const started = Date.now();
  const modelAttempts = [];
  const origCallModel = adapters.callModel;
  adapters.callModel = async (opts) => {
    modelAttempts.push({
      messages: (opts.messages || []).length,
      tools: (opts.tools || []).length,
      lastUser: String((opts.messages || []).filter((m) => m.role === "user").pop()?.content ?? "").slice(0, 80),
    });
    return origCallModel(opts);
  };

  runTurn({
    ...adapters,
    userText: question,
    history: [],
    mode: "ask",
    entries,
    settings: settingsObj,
    ctx,
    signal: ctl.signal,
    onEvent: (e) => events.push(e),
  })
    .then((res) => {
      clearTimeout(timer);
      console.log(JSON.stringify({
        ok: res.ok !== false,
        question,
        reply: res.text,
        error: res.error || null,
        elapsedMs: Date.now() - started,
        provider: { name: entries[0].name, url: entries[0].url, model: entries[0].model, protocol: entries[0].protocol },
        modelAttempts,
        tiers: events.filter((e) => e.tier).map((e) => e.tier),
        errors: events.filter((e) => e.error).map((e) => e.error),
        tokens: events.filter((e) => typeof e.token === "string").map((e) => e.token).join(""),
      }, null, 2));
      if (!res.ok) process.exitCode = 1;
    })
    .catch((err) => {
      clearTimeout(timer);
      console.log(JSON.stringify({ ok: false, error: String(err?.stack || err) }));
      process.exitCode = 1;
    });
}

main();
