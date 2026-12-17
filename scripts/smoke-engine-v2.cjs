"use strict";

/**
 * Live smoke test for KetCode Engine v2.
 * Reads the user's real settings.json + models.json (READ ONLY, never writes),
 * runs real turns through engine/index.cjs using the live adapters, and prints the reply.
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

function loadEntries() {
  const settingsFile = path.join(dataDir, "settings.json");
  const modelsFile = path.join(dataDir, "models.json");
  if (!fs.existsSync(settingsFile) || !fs.existsSync(modelsFile)) {
    return { error: `No KetCode data at ${dataDir}` };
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
  if (!entries.length) return { error: "No models configured" };
  return { settings, entries };
}

async function runOne(question, settings, entries) {
  const { createLiveAdapters } = require("../electron/engine/adapters.cjs");
  const { runTurn } = require("../electron/engine/index.cjs");
  const ctl = new AbortController();
  const timer = setTimeout(() => { ctl.abort(); }, TIMEOUT_MS);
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
      lastUser: String((opts.messages || []).filter((m) => m.role === "user").pop()?.content ?? opts.messages?.[0]?.content ?? "").slice(0, 80),
    });
    return origCallModel(opts);
  };
  const origCallLocal = adapters.callLocal;
  adapters.callLocal = async (opts) => {
    const msgs = Array.isArray(opts?.messages) ? opts.messages : (opts?.prompt ? [{ role: "user", content: opts.prompt }] : []);
    modelAttempts.push({
      messages: msgs.length,
      tools: (opts?.tools || []).length,
      lastUser: String(msgs.filter((m) => m.role === "user").pop()?.content ?? "").slice(0, 80),
    });
    return origCallLocal(opts);
  };

  try {
    const res = await runTurn({
      ...adapters,
      userText: question,
      history: [],
      mode: "ask",
      entries,
      settings: settingsObj,
      ctx,
      signal: ctl.signal,
      onEvent: (e) => events.push(e),
    });
    clearTimeout(timer);
    return {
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
      // Check that the received user text actually contains the question.
      receivedUserTextOk: modelAttempts.some((a) => String(a.lastUser).includes(question)),
    };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, question, error: String(err?.stack || err), modelAttempts };
  }
}

async function main() {
  const loaded = loadEntries();
  if (loaded.error) {
    console.log(JSON.stringify({ ok: false, error: loaded.error }));
    process.exitCode = 1;
    return;
  }
  const { settings, entries } = loaded;

  // 1. Chat-only message.
  const chatRes = await runOne("whats 2+2", settings, entries);
  // 2. Tool task.
  const toolRes = await runOne(question, settings, entries);

  const chatOk = chatRes.ok && chatRes.receivedUserTextOk;
  const toolOk = toolRes.ok && toolRes.receivedUserTextOk;

  console.log(JSON.stringify({
    ok: chatOk && toolOk,
    chat: { question: "whats 2+2", ok: chatOk, receivedUserTextOk: chatRes.receivedUserTextOk, reply: chatRes.reply, error: chatRes.error },
    tool: { question, ok: toolOk, receivedUserTextOk: toolRes.receivedUserTextOk, reply: toolRes.reply, error: toolRes.error },
  }, null, 2));

  if (!(chatOk && toolOk)) process.exitCode = 1;
}

main();
