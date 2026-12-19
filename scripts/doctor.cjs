"use strict";

/**
 * KetCode doctor: checks the live providers through the SAME code paths the engine uses.
 * - local (:8080) and cloud ("My model" / FreeLLMAPI): adapters.callModel, plain message +
 *   one echo tool-call round trip.
 * - web consult: adapters.askWeb -> real WebConsult wrapper (Electron window when run via
 *   `npm run doctor`, which runs under Electron).
 *
 * Prints one line per provider: PASS/FAIL/WARN, latency, entry/model, failure reason.
 * Exit code 1 when local OR cloud fails; web consult failure is WARN only.
 * Never prints API keys (redacted in reasons/URLs).
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Same data-dir resolution as electron/main.cjs: KETCODE_DATA_DIR override, else
// app.getPath("userData") under the KetCode app name (%APPDATA%\\KetCode on Windows).
function resolveUserDataPath(env = process.env) {
  if (env.KETCODE_DATA_DIR) return env.KETCODE_DATA_DIR;
  const path = require("node:path");
  const os = require("node:os");
  const appData = env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, "KetCode");
}

// Must run before app.whenReady() so safeStorage uses KetCode's userData identity.
function applyElectronIdentity(electron, env = process.env) {
  const userDataPath = resolveUserDataPath(env);
  const app = electron && electron.app;
  if (app) {
    if (typeof app.setName === "function") app.setName("KetCode");
    if (typeof app.setPath === "function") app.setPath("userData", userDataPath);
  }
  return userDataPath;
}

function keyDecryptReason(entry, userDataPath) {
  return `API key for ${entry?.name || "(unnamed)"} could not be decrypted (safeStorage) - re-save it in KetCode settings (userData: ${userDataPath})`;
}

const PROMPT = "Reply with the single word: pong";
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const TOOL_PROMPT = 'Call the echo tool with the text "ping". After you get the tool result, reply with the echoed text.';
const ECHO_TOOL = {
  name: "echo",
  description: "Echo the given text back as a tool result.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string", description: "Text to echo back" } },
    required: ["text"],
  },
};

const UNREACHABLE_RE =
  /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|fetch failed|socket hang up|connection failed|network error|timed? out|connect timeout/i;

function redactSecrets(message, secrets = []) {
  let s = String(message ?? "");
  for (const key of secrets) {
    if (key && String(key).length >= 4) s = s.split(String(key)).join("[redacted]");
  }
  s = s.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}\b/g, "[redacted]");
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._-]{6,}/gi, "$1[redacted]");
  s = s.replace(/((?:api[_-]?key|token)["'\s:=]+)[A-Za-z0-9._-]{6,}/gi, "$1[redacted]");
  return s;
}

function selectProviders(entries = [], settings = {}) {
  const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
  const localEntry =
    list.find((e) => /(?:127\.0\.0\.1|localhost|\[::1\]):8080\b/i.test(String(e.url || ""))) || {
      name: "local",
      url: "http://127.0.0.1:8080/v1",
      protocol: "openai",
      model: settings?.local?.model || "qwen",
      apiKey: "",
    };
  const cloudEntry =
    list.find((e) => /my\s*model/i.test(String(e.name || "")) || /freellmapi/i.test(String(e.name || "")) || /:31415\b/.test(String(e.url || ""))) ||
    list.find((e) => e !== localEntry && !/:8080\b/.test(String(e.url || ""))) ||
    null;
  return { localEntry, cloudEntry };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function makeAdaptersFor(opts, provider, entry) {
  if (opts.adapters) return opts.adapters;
  if (typeof opts.createAdapters === "function") {
    return opts.createAdapters({ provider, entry, settings: opts.settings || {}, ctx: opts.ctx || {} });
  }
  const { createLiveAdapters } = require("../electron/engine/adapters.cjs");
  const settingsStore = { get: () => opts.settings || {} };
  return createLiveAdapters({
    entries: entry ? [entry] : [],
    settings: settingsStore,
    ctx: opts.ctx || {},
    sessionId: `doctor-${provider}`,
  });
}

/**
 * Calls adapters.callModel with retry for an unreachable local server.
 * expect: "text" -> non-empty reply required; "any" -> only transport/model errors fail.
 */
async function callAdapter(adapters, params, { isLocal, entry, opts, secrets, expect = "text" }) {
  const started = Date.now();
  const retryWindow = opts.localRetryWindowMs ?? 30000;
  const retryDelay = opts.localRetryDelayMs ?? 1500;
  let lastReason = "unknown error";

  for (;;) {
    let raw = null;
    let thrown = null;
    try {
      raw = await adapters.callModel(params);
    } catch (err) {
      thrown = err;
    }
    const text = String(raw?.text ?? "");
    const errorText = thrown
      ? `call failed: ${String(thrown?.message || thrown)}`
      : raw?.error === true
        ? text || "model returned an error"
        : /^Error:/i.test(text.trim())
          ? text
          : "";

    if (!errorText) {
      if (expect === "any") return { ok: true, raw, text };
      if (text.trim()) return { ok: true, raw, text };
      return { ok: false, reason: "empty reply" };
    }

    lastReason = /\b401\b|unauthorized/i.test(errorText)
      ? "provider rejected the key (401)"
      : redactSecrets(errorText, secrets);
    if (isLocal && UNREACHABLE_RE.test(errorText) && Date.now() - started < retryWindow) {
      await sleep(retryDelay);
      continue;
    }
    return { ok: false, reason: lastReason };
  }
}

async function runModelProvider(provider, entry, opts, secretsAll) {
  const started = Date.now();
  const base = {
    provider,
    status: "FAIL",
    latencyMs: 0,
    entryName: entry?.name || "",
    url: entry?.url || "",
    model: entry?.model || "",
    reason: "",
    details: "",
  };

  if (!entry) {
    return { ...base, reason: `no ${provider} provider configured` };
  }
  if (provider === "cloud" && !/https?:/i.test(String(entry.url || "").trim()) && !/^http/i.test(String(entry.url || ""))) {
    return { ...base, reason: `no cloud provider configured (expected "My model" via FreeLLMAPI)` };
  }

  const userDataPath = opts.userDataPath || resolveUserDataPath();
  const rawKey = String(entry.apiKey || "").trim();
  // Never send a request with a missing/undecrypted key: provider would just answer 401.
  if (entry.keyError || (provider === "cloud" && !rawKey)) {
    return { ...base, reason: keyDecryptReason(entry, userDataPath) };
  }

  const secrets = [entry.apiKey, ...secretsAll].filter(Boolean);
  const adapters = makeAdaptersFor(opts, provider, entry);
  if (!adapters || typeof adapters.callModel !== "function") {
    return { ...base, reason: "adapters.callModel is not available" };
  }

  let answeredModel = entry.model;
  const onEvent = (e) => {
    if (e && e.responseModel) answeredModel = String(e.responseModel);
    else if (e && e.model && !answeredModel) answeredModel = String(e.model);
  };
  const timeoutMs = opts.timeoutMs ?? 30000;

  // 1. Plain non-empty reply.
  const plain = await callAdapter(
    adapters,
    { messages: [{ role: "user", content: PROMPT }], timeoutMs, onEvent },
    { isLocal: provider === "local", entry, opts, secrets, expect: "text" }
  );
  if (!plain.ok) {
    return { ...base, model: answeredModel, latencyMs: Date.now() - started, reason: plain.reason };
  }
  if (plain.raw?.model) answeredModel = String(plain.raw.model);

  // 2. One echo tool-call round trip.
  const messages = [{ role: "user", content: TOOL_PROMPT }];
  const first = await callAdapter(
    adapters,
    { messages, tools: [ECHO_TOOL], timeoutMs, onEvent },
    { isLocal: provider === "local", entry, opts, secrets, expect: "any" }
  );
  if (first.raw?.model) answeredModel = String(first.raw.model);
  if (!first.ok) {
    return {
      ...base,
      model: answeredModel,
      latencyMs: Date.now() - started,
      reason: `tool call: ${first.reason}`,
    };
  }
  const calls = Array.isArray(first.raw?.toolCalls) ? first.raw.toolCalls : [];
  const echo = calls.find((tc) => tc && tc.name === "echo");
  if (!echo) {
    const snippet = String(first.text || "").trim().slice(0, 120);
    return {
      ...base,
      model: answeredModel,
      latencyMs: Date.now() - started,
      reason: `model did not call the echo tool${snippet ? ` (reply: ${redactSecrets(snippet, secrets)})` : ""}`,
    };
  }

  messages.push({ role: "assistant", text: String(first.raw?.text || ""), toolCalls: calls });
  messages.push({
    role: "tool",
    toolCallId: echo.id || "call-1",
    toolName: "echo",
    name: "echo",
    content: JSON.stringify({ ok: true, echoed: echo.args?.text ?? "" }),
  });
  const final = await callAdapter(
    adapters,
    { messages, timeoutMs, onEvent },
    { isLocal: provider === "local", entry, opts, secrets, expect: "text" }
  );
  if (!final.ok) {
    return {
      ...base,
      model: answeredModel,
      latencyMs: Date.now() - started,
      reason: `after tool round-trip: ${final.reason}`,
    };
  }
  if (final.raw?.model) answeredModel = String(final.raw.model);

  return {
    ...base,
    status: "PASS",
    model: answeredModel || entry.model,
    latencyMs: Date.now() - started,
    details: "reply=ok tool-roundtrip=ok",
  };
}

async function runWebProvider(opts, secretsAll) {
  const started = Date.now();
  const service = opts.webService || opts.settings?.webconsult?.service || "gemini";
  const base = {
    provider: "web",
    status: "WARN",
    latencyMs: 0,
    entryName: "",
    url: "",
    model: service,
    service,
    reason: "",
    details: "",
  };
  if (process.env.KETCODE_DOCTOR_SKIP_WEB === "1") {
    return { ...base, reason: "skipped (KETCODE_DOCTOR_SKIP_WEB=1)" };
  }
  const adapters = makeAdaptersFor(opts, "web", null);
  if (!adapters || typeof adapters.askWeb !== "function") {
    return { ...base, reason: "web consult unavailable" };
  }
  try {
    const res = await withTimeout(
      adapters.askWeb({ service, question: PROMPT }),
      opts.webTimeoutMs ?? 60000,
      "web consult"
    );
    const answer = String(res?.answer ?? res?.text ?? "").trim();
    const model = res?.service || service;
    if (res && res.ok !== false && answer) {
      return {
        ...base,
        status: "PASS",
        model,
        service: model,
        latencyMs: Date.now() - started,
        details: "answer=ok",
      };
    }
    const reason = res?.reason || res?.error || "empty reply";
    return {
      ...base,
      model,
      service: model,
      latencyMs: Date.now() - started,
      reason: redactSecrets(reason, secretsAll),
    };
  } catch (err) {
    return {
      ...base,
      latencyMs: Date.now() - started,
      reason: redactSecrets(String(err?.message || err), secretsAll),
    };
  }
}

async function runImageCheck(opts, localResult, localEntry, secretsAll) {
  const started = Date.now();
  const base = {
    provider: "image",
    status: "SKIP",
    latencyMs: 0,
    entryName: localEntry?.name || "",
    url: localEntry?.url || "",
    model: localEntry?.model || "",
    reason: "",
    details: "",
  };
  if (opts.skipImageCheck || process.env.KETCODE_DOCTOR_SKIP_IMAGE === "1") {
    return { ...base, reason: "image check disabled" };
  }
  if (!localEntry) return { ...base, reason: "no local provider configured" };
  if (!localResult || localResult.status !== "PASS") {
    return { ...base, reason: "local provider failed; image check skipped" };
  }
  const adapters = makeAdaptersFor(opts, "local", localEntry);
  if (!adapters || typeof adapters.callModel !== "function") {
    return { ...base, reason: "adapters.callModel is not available" };
  }
  const secrets = [localEntry.apiKey, ...secretsAll].filter(Boolean);
  let answeredModel = localEntry.model || "";
  const onEvent = (e) => {
    if (e && e.responseModel) answeredModel = String(e.responseModel);
    else if (e && e.model && !answeredModel) answeredModel = String(e.model);
  };
  const res = await callAdapter(
    adapters,
    {
      messages: [
        {
          role: "user",
          content: PROMPT,
          text: PROMPT,
          images: [{ mime: "image/png", data: TINY_PNG_B64 }],
        },
      ],
      timeoutMs: opts.timeoutMs ?? 30000,
      onEvent,
    },
    { isLocal: true, entry: localEntry, opts, secrets, expect: "text" }
  );
  if (!res.ok) {
    return {
      ...base,
      status: "FAIL",
      model: answeredModel,
      latencyMs: Date.now() - started,
      reason: res.reason,
    };
  }
  if (res.raw?.model) answeredModel = String(res.raw.model);
  return {
    ...base,
    status: "PASS",
    model: answeredModel,
    latencyMs: Date.now() - started,
    details: "image=ok",
  };
}

function formatLine(result) {
  const parts = [result.status, result.provider];
  if (result.provider === "web") {
    parts.push(`service=${result.service || result.model || "?"}`);
    if (result.model && result.model !== result.service) parts.push(`model=${result.model}`);
  } else {
    parts.push(`entry=${result.entryName || "(unnamed)"}`);
    parts.push(`model=${result.model || "?"}`);
    if (result.url) parts.push(`url=${result.url}`);
  }
  parts.push(`latency=${result.latencyMs}ms`);
  if (result.details) parts.push(`details=${result.details}`);
  if (result.reason) parts.push(`reason=${result.reason}`);
  return parts.join(" ");
}

/**
 * Pure-ish runner: takes entries and optional injected adapters/createAdapters for tests.
 * Prints one line per provider and returns { ok, exitCode, results, lines }.
 */
async function runDoctor(opts = {}) {
  const entries = Array.isArray(opts.entries) ? opts.entries : [];
  const envTimeout = Number(process.env.KETCODE_DOCTOR_TIMEOUT_MS);
  if (opts.timeoutMs == null && Number.isFinite(envTimeout) && envTimeout > 0) opts = { ...opts, timeoutMs: envTimeout };
  const envRetry = Number(process.env.KETCODE_DOCTOR_LOCAL_RETRY_MS);
  if (opts.localRetryWindowMs == null && Number.isFinite(envRetry) && envRetry >= 0) opts = { ...opts, localRetryWindowMs: envRetry };
  const envWeb = Number(process.env.KETCODE_DOCTOR_WEB_TIMEOUT_MS);
  if (opts.webTimeoutMs == null && Number.isFinite(envWeb) && envWeb > 0) opts = { ...opts, webTimeoutMs: envWeb };
  const { localEntry, cloudEntry } = opts.localEntry || opts.cloudEntry
    ? { localEntry: opts.localEntry || selectProviders(entries, opts.settings).localEntry, cloudEntry: opts.cloudEntry || selectProviders(entries, opts.settings).cloudEntry }
    : selectProviders(entries, opts.settings);
  const secretsAll = entries.map((e) => e && e.apiKey).filter(Boolean);
  const print = typeof opts.print === "function" ? opts.print : (line) => console.log(line);
  const progress = typeof opts.progress === "function" ? opts.progress : (opts.print ? () => {} : print);

  // Emit progress before each potentially slow live probe. The initial userData line is
  // bootstrap output, not completion; these markers prevent a caller from rerunning doctor.
  progress("RUNNING doctor local provider probe; wait for PASS/FAIL/WARN before retrying.");
  const local = await runModelProvider("local", localEntry, opts, secretsAll);
  progress("RUNNING doctor cloud provider probe; wait for PASS/FAIL/WARN before retrying.");
  const cloud = await runModelProvider("cloud", cloudEntry, opts, secretsAll);
  progress("RUNNING doctor web consult probe; wait for PASS/FAIL/WARN before retrying.");
  const web = await runWebProvider(opts, secretsAll);
  progress("RUNNING doctor image probe; wait for PASS/FAIL/WARN before retrying.");
  const image = await runImageCheck(opts, local, localEntry, secretsAll);
  const results = [local, cloud, web, image];
  const lines = results.map(formatLine);
  for (const line of lines) print(line);
  const ok = local.status === "PASS" && cloud.status === "PASS" && image.status !== "FAIL";
  const exitCode = ok ? 0 : 1;
  const newLogPath = opts.eventLogPath || opts.eventsLogPath || null;
  if (newLogPath) {
    try {
      const { createEventLog } = require("../electron/engine/event-log.cjs");
      const logger = createEventLog({
        path: newLogPath,
        sessionId: "doctor",
        turnId: opts.doctorRunId || `doctor-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        secrets: secretsAll,
      });
      for (const r of results) {
        const reason = r.reason ? String(r.reason).replace(/\s*\(reply:[^)]*\)/gi, "").trim() : "";
        logger.log("doctor_result", {
          provider: r.provider,
          status: r.status,
          entry: r.entryName || null,
          model: r.model || null,
          ...(r.service ? { service: r.service } : {}),
          latency_ms: r.latencyMs,
          ...(r.details ? { details: r.details } : {}),
          ...(reason ? { reason } : {}),
          ...(r.url ? { url: r.url } : {}),
        });
      }
      await logger.flush();
    } catch {
      /* logging must never change the doctor result */
    }
  } else if (opts.dataDir) {
    const logTarget = require("node:path").join(String(opts.dataDir), "events.log");
    try {
      const { appendEvent } = require("../electron/eventlog.cjs");
      appendEvent(logTarget, {
        kind: "doctor",
        ok,
        exitCode,
        userData: opts.userDataPath || resolveUserDataPath(),
        providers: results.map((r) => ({
          provider: r.provider,
          status: r.status,
          latencyMs: r.latencyMs,
          ...(r.model ? { model: r.model } : {}),
          ...(r.reason ? { reason: r.reason } : {}),
        })),
      });
    } catch {
      /* logging must never change the doctor result */
    }
  }
  return { ok, exitCode, results, lines };
}

function detectElectron() {
  try {
    const e = require("electron");
    if (e && e.app && typeof e.app.whenReady === "function") return e;
  } catch {
    /* not running under Electron */
  }
  return null;
}

function makeConsultWindow(electron) {
  const { BrowserWindow } = electron;
  return new BrowserWindow({
    width: 1100,
    height: 800,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      partition: "persist:consult",
      backgroundThrottling: false,
    },
  });
}

async function main() {
  const electron = detectElectron();
  const dataDir = resolveUserDataPath(process.env);
  if (electron) {
    applyElectronIdentity(electron, process.env);
    if (typeof electron.app.on === "function") electron.app.on("window-all-closed", () => {});
  }
  console.log(`userData=${dataDir}`);
  if (electron) {
    await electron.app.whenReady();
  }
  const fs = require("node:fs");
  const path = require("node:path");

  let settings = {};
  try {
    const settingsFile = path.join(dataDir, "settings.json");
    if (fs.existsSync(settingsFile)) settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  } catch {
    settings = {};
  }

  const { Keystore, memorySafe } = require("../electron/keystore.cjs");
  let keystore = null;
  try {
    const safe =
      electron && electron.safeStorage && electron.safeStorage.isEncryptionAvailable()
        ? electron.safeStorage
        : memorySafe();
    keystore = new Keystore(dataDir, { safe });
  } catch {
    keystore = null;
  }
  const entries = ((keystore && keystore.store && keystore.store.entries) || []).map((e) => {
    let apiKey = "";
    let keyError = false;
    if (e.apiKeyEnc) {
      try {
        apiKey = (keystore && keystore.decrypt(e.apiKeyEnc)) || "";
      } catch {
        apiKey = "";
      }
      if (!String(apiKey).trim()) keyError = true;
    }
    return { id: e.id, name: e.name, url: e.url, protocol: e.protocol, model: e.model, apiKey, keyError };
  });

  let webConsult = null;
  if (electron) {
    try {
      const { WebConsult } = require("../electron/webconsult.cjs");
      webConsult = new WebConsult(dataDir, { makeWindow: () => makeConsultWindow(electron) });
    } catch {
      webConsult = null;
    }
  }

  const settingsStore = { get: () => settings };
  const ctx = {
    projectDir: settings.projects?.current || process.cwd(),
    dataDir,
    settings: settingsStore,
    webConsult,
    webPool: null,
  };
  const { createLiveAdapters } = require("../electron/engine/adapters.cjs");

  let result;
  try {
    result = await runDoctor({
      entries,
      settings,
      userDataPath: dataDir,
      eventsLogPath: path.join(dataDir, "events.log"),
      ctx,
      createAdapters: ({ entry }) =>
        createLiveAdapters({
          entries: entry ? [entry] : [],
          settings: settingsStore,
          ctx,
          sessionId: "doctor",
        }),
      print: (line) => console.log(line),
      progress: (line) => console.log(line),
    });
  } catch (err) {
    console.log(`FAIL doctor error=${redactSecrets(String(err?.message || err), entries.map((e) => e.apiKey))}`);
    result = { exitCode: 1 };
  }
  process.exitCode = result.exitCode;

  if (electron) {
    try {
      if (webConsult && webConsult.win && typeof webConsult.win.destroy === "function") webConsult.win.destroy();
    } catch {
      /* ignore */
    }
    // app.exit() stops the hidden consult page/ask workers immediately after printing.
    electron.app.exit(result.exitCode);
  }
}

// Electron does not always set require.main === module for the entry script, so also
// start when running in an Electron main process (under plain Node tests this is null).
if (require.main === module || detectElectron()) {
  main().catch((err) => {
    console.log(`FAIL doctor error=${redactSecrets(String(err?.message || err))}`);
    process.exitCode = 1;
    const e = detectElectron();
    if (e) e.app.quit();
  });
}

module.exports = {
  runDoctor,
  selectProviders,
  redactSecrets,
  formatLine,
  resolveUserDataPath,
  applyElectronIdentity,
  PROMPT,
  ECHO_TOOL,
  TINY_PNG_B64,
};
