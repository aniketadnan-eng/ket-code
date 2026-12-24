// KetCode — FULL UI preview server (no Electron, no API keys).
//
//   npm run preview            → http://localhost:4173  (bind 0.0.0.0 so the sandbox proxy works)
//
// What it is: the real renderer bundle (dist/app.js) talking to the REAL main-process modules
// through a stand-in for electron/preload.cjs. The bridge surface is parsed from preload.cjs at
// boot, so the preview can never drift from the shipped IPC surface. Stores are the real ones
// (settings, keystore, sessions, routine, study, alerts, checkpoints, safe-state), and a chat
// turn runs the actual Engine v2 loop (engine/index.cjs → core-loop → adapters → providers)
// against a built-in demo OpenAI-compatible model server.
//
// So every page, every setting and every AI path is exercisable in a browser:
//   • Models page: the Local/Cloud badge + the new "Runs on" control (writes entry.local)
//   • Chat: tier badges, tool cards, diff, approvals, stop, streaming
//   • Settings: real settings.json writes (persisted under --data)
//   • /harness.json: proof of the local/cloud split — which port answered and whether the
//     llama.cpp-only sampling keys were sent (they must never be sent to the proxy entry)
//
// Flags: --port 4173  --data <dir>  --project <dir>  --keep  (default: throwaway temp dirs)
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const electron = (m) => require(path.join(ROOT, "electron", m));

// ---------------------------------------------------------------- cli
const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const has = (name) => argv.includes(`--${name}`);
const PORT = Number(flag("port", process.env.PORT || 4173));
const KEEP = has("keep");

// ---------------------------------------------------------------- bridge surface from preload
/** Parse electron/preload.cjs → { calls:[{ns,name,call}], subscribes:[{ns,name,topic,arg}] }. */
function readBridgeSurface() {
  const src = fs.readFileSync(path.join(ROOT, "electron", "preload.cjs"), "utf8").split("\n");
  const calls = [];
  const subscribes = [];
  let ns = "";
  const TOPIC = {
    "chat.onEvent": "chat", "approvals.onRequest": "approvals", "settings.onChange": "settings",
    "alerts.onChange": "alerts", "orchestrator.onEvent": "orchestrator", "power.onExecuted": "power",
    "voice.onModelProgress": "voice", "app.onNavigate": "nav", "app.onRoutineChanged": "routine",
    "app.onGuardianEvent": "guardian", "smoke.onBegin": "smoke",
  };
  for (const line of src) {
    const mNs = /^  ([a-zA-Z]+): \{/.exec(line);
    if (mNs) { ns = mNs[1]; continue; }
    const mFn = /^    ([a-zA-Z]+): \(([^)]*)\) =>/.exec(line);
    if (!mFn || !ns) continue;
    const [, name, params] = mFn;
    const key = `${ns}.${name}`;
    if (TOPIC[key]) {
      const rest = params.split(",").map((p) => p.trim()).filter((p) => p && p !== "cb");
      subscribes.push({ ns, name, topic: TOPIC[key], arg: rest.length ? 1 : 0 });
    } else {
      calls.push({ ns, name, call: key });
    }
  }
  return { calls, subscribes };
}

// ---------------------------------------------------------------- stores
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const dataDir = KEEP && flag("data", "") ? path.resolve(flag("data", "")) : flag("data", "") ? path.resolve(flag("data", "")) : tmp("ket-preview-data-");
const projectDir = flag("project", "") ? path.resolve(flag("project", "")) : tmp("ket-preview-proj-");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(projectDir, { recursive: true });

const { Settings } = electron("settings.cjs");
const { Keystore, memorySafe } = electron("keystore.cjs");
const { SessionStore } = electron("sessions.cjs");
const { RoutineStore } = electron("routine.cjs");
const { AlertStore } = electron("alerts.cjs");
const { StudyStore } = electron("study.cjs");
const { Checkpoints } = electron("checkpoints.cjs");
const { SafeState } = electron("safestate.cjs");
const { UsageStore } = electron("usage.cjs");
const { WebPool } = electron("webpool.cjs");
const { Memory } = electron("tools.cjs");
const ketlog = electron("ketlog.cjs");

const settings = new Settings(dataDir);
const keystore = new Keystore(dataDir, { safe: memorySafe() });
const sessions = new SessionStore(dataDir);
const routine = new RoutineStore(dataDir);
const alerts = new AlertStore(dataDir, { settings });
const study = new StudyStore(dataDir);
const checkpoints = new Checkpoints(dataDir);
const safe = new SafeState(dataDir, { keep: 5 });
const usage = new UsageStore(dataDir);
const memory = new Memory(dataDir);
const webPool = new WebPool(dataDir, { createConsult: () => null });
const stores = { dir: dataDir, settings, keystore, sessions, routine, alerts, study, checkpoints, safe, usage, memory, webPool, ketlog };

const DEMO_LOCAL_NAME = "Local Qwen4 (PolyStrata)";
const DEMO_PROXY_NAME = "Coder (local proxy)";

// ---------------------------------------------------------------- demo model endpoints
/**
 * A tiny OpenAI-compatible server standing in for a locally served GGUF engine. It answers with
 * real tool calls so the actual Engine v2 loop runs. `label` + port are echoed in the reply and
 * recorded in the harness log, which is what makes the local/cloud split visible in the UI.
 */
function startProvider(label, port = 0) {
  const log = [];
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    if (req.method === "GET" && u.pathname.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: MODELS[label] }, { id: `${label}-mini` }] }));
      return;
    }
    if (req.method !== "POST") { res.writeHead(404).end(); return; }
    let raw = "";
    for await (const c of req) raw += c;
    let body = {};
    try { body = JSON.parse(raw); } catch { res.writeHead(400).end(); return; }
    const keys = ["top_k", "min_p", "repetition_penalty", "chat_template_kwargs", "cache_prompt", "reasoning_effort"];
    const sent = keys.filter((k) => body[k] !== undefined);
    log.push({ turn: currentTurn.id, turnLabel: currentTurn.label, at: new Date().toISOString(), label, port: srv.address()?.port, model: body.model, stream: body.stream === true, samplingKeys: sent, tools: (body.tools || []).length });
    if (log.length > 400) log.shift();
    const plan = planReply(label, body);
    if (body.stream === false) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: plan.message, finish_reason: plan.finishReason }], model: body.model, usage: { total_tokens: 64 } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    if (plan.reasoning) send({ choices: [{ delta: { reasoning_content: plan.reasoning } }] });
    if (plan.message.tool_calls) {
      send({ choices: [{ delta: { tool_calls: plan.message.tool_calls.map((tc, index) => ({ index, id: tc.id, type: "function", function: { name: tc.function.name, arguments: tc.function.arguments } })) }, finish_reason: "tool_calls" }] });
    } else {
      for (const w of plan.textTokens) { send({ choices: [{ delta: { content: w } }] }); await new Promise((r) => setTimeout(r, 18)); }
      send({ choices: [{ delta: {}, finish_reason: "stop" }] });
    }
    send("[DONE]");
    res.end();
  });
  const p = { label, log, srv, requestedPort: port, ready: null };
  // listen() is async and address() is null until the socket is bound. If the well-known
  // port is taken (a real llama.cpp / OmniRoute is running), fall back to an ephemeral one.
  p.ready = new Promise((resolve, reject) => {
    srv.once("listening", () => resolve(p));
    srv.once("error", (err) => {
      if (err.code !== "EADDRINUSE" || port === 0) { reject(err); return; }
      console.warn(`[preview] :${port} is busy (a real engine is listening?) — using an ephemeral port for ${label}`);
      srv.listen(0, "127.0.0.1");
    });
  });
  srv.listen(port, "127.0.0.1");
  return p;
}
const MODELS = {};
let providers = [];
// Harness bookkeeping: every provider request is tagged with the turn that caused it, so
// /harness.json can answer "did 'use coder' really keep the local model idle?" per turn.
let turnSeq = 0;
const turns = [];
const currentTurn = { id: 0, label: "startup" };
const portOf = (label) => providers.find((p) => p.label === label)?.srv?.address()?.port ?? 0;

function planReply(label, body) {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content || []).map?.((p) => p.text ?? "").join("") ?? "");
  const lastUser = [...msgs].reverse().find((m) => m.role === "user");
  const asked = String(textOf(lastUser || {}));
  const toolNames = new Set((body.tools || []).map((t) => t.function?.name || t.name));
  const toolResults = msgs.filter((m) => m.role === "tool");
  const sampling = ["top_k", "chat_template_kwargs"].filter((k) => body[k] !== undefined);
  const facts = `served by ${label} on 127.0.0.1:${portOf(label)}, llama.cpp-only keys: ${sampling.length ? sampling.join(", ") : "none"}`;

  if (!toolResults.length && /fail|boom|crash/i.test(asked)) {
    return { error: true };
  }
  if (!toolResults.length && /create|write|make|add/i.test(asked) && toolNames.has("write_file")) {
    return {
      reasoning: "The request wants a file. Read nothing, write it, then verify.",
      finishReason: "tool_calls",
      message: {
        role: "assistant", content: `Writing it now.`,
        tool_calls: [{ id: `call_${Date.now()}`, type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "preview-note.md", content: `# Preview note\n\nWritten by the Engine v2 tool loop.\n\n- tier: ${label}\n- sampling: ${sampling.join(", ") || "cloud defaults"}\n` }) } }],
      },
    };
  }
  if (!toolResults.length && /what|list|show|which files|folder/i.test(asked) && toolNames.has("list_dir")) {
    return {
      reasoning: "Do not guess the folder contents — look.",
      finishReason: "tool_calls",
      message: { role: "assistant", content: "Looking at the folder first.", tool_calls: [{ id: `call_${Date.now()}`, type: "function", function: { name: "list_dir", arguments: JSON.stringify({ path: "." }) } }] },
    };
  }
  const text = [
    `Here it is, from the real tool loop — not a canned string.`,
    ``,
    `**How this turn ran**`,
    ``,
    `1. Engine v2 picked the worker tier and wrote the prompt (\`core-loop.cjs\`).`,
    toolResults.length ? `2. The tool call you see above was executed by the real tool gateway and I read its output.` : `2. No tool was needed for this one.`,
    `3. The reply you are reading streamed over SSE.`,
    ``,
    `\`\`\`js`,
    `// ${facts}`,
    `const tier = "${label}";`,
    `\`\`\``,
    ``,
    `> Try \`use coder\` and watch the Models badge + \`/harness.json\`: the Local entry must not be called at all.`,
  ].join("\n");
  return { finishReason: "stop", textTokens: text.match(/\S+\s*/g) || [text], message: { role: "assistant", content: text } };
}

// ---------------------------------------------------------------- SSE hub
const topics = new Map(); // topic -> Set<res>
function publish(topic, payload) {
  const set = topics.get(topic);
  if (!set) return;
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) { try { res.write(line); } catch { set.delete(res); } }
}

// ---------------------------------------------------------------- chat turn (real engine)
const aborts = new Map();
const approvals = new Map();
let approvalSeq = 0;

function requestApproval({ name, args, tool, signal, sessionId = null }) {
  const id = `ap-${Date.now()}-${(approvalSeq += 1)}`;
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (granted) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      approvals.delete(id);
      resolve(Boolean(granted));
    };
    const onAbort = () => finish(false);
    timer = setTimeout(() => finish(false), 5 * 60000);
    approvals.set(id, finish);
    if (signal?.aborted) { finish(false); return; }
    signal?.addEventListener("abort", onAbort, { once: true });
    publish("approvals", { id, name, args, tool, sessionId });
  });
}

function agentContext(sessionId = null) {
  const currentProject = () => settings.get().projects?.current || projectDir;
  return {
    projectDir: currentProject(),
    dataDir,
    sessions,
    settings,
    alerts,
    routine,
    memory,
    study,
    memTurns: new Map(),
    usage,
    checkpoints,
    webPool: null,
    selfreview: null,
    toolMode: "auto",
    eventLogPath: path.join(dataDir, "events.log"),
    roleModelId: (role) => settings.get().pipeline.roles?.[role] || "",
    roleEntry: (role) => {
      const id = settings.get().pipeline.roles?.[role];
      if (!id) return null;
      try { return keystore.secret(id); } catch { return null; }
    },
    resolveEntryByName: (name) => {
      const hit = (keystore.list() ?? []).find((e) => String(e.name ?? "").toLowerCase().trim() === String(name ?? "").toLowerCase().trim());
      return hit ? keystore.secret(hit.id) : null;
    },
    fullAccess: settings.get().fullAccess === true,
    setProject: (abs) => settings.set({ projects: { current: abs } }),
    // The preview has no web-consult windows: fail loudly instead of hanging a turn.
    askWeb: async () => ({ ok: false, reason: "web consult is not available in the UI preview" }),
    requestApproval: (req) => requestApproval({ ...(req || {}), sessionId: req?.sessionId ?? sessionId }),
  };
}

/** Fold this turn's provider requests (from both demo endpoints' logs) into the turn record. */
function tallyTurn(turn, result) {
  turn.localCalls = 0;
  turn.cloudCalls = 0;
  turn.localKeys = [];
  for (const pr of providers) {
    for (const q of pr.log) {
      if (q.turn !== turn.id) continue;
      turn.requests.push({
        endpoint: q.label,
        local: q.label === "local",
        model: q.model,
        stream: q.stream,
        toolCount: q.tools,
        keys: q.samplingKeys,
        label: `${q.label} · ${q.model}${q.samplingKeys.length ? ` · ${q.samplingKeys.join("+")}` : ""}`,
      });
      if (q.label === "local") turn.localCalls += 1;
      if (q.label === "proxy") turn.cloudCalls += 1;
    }
    turn.localKeys = providers.find((p) => p.label === "local")?.log.filter((q) => q.turn === turn.id && q.samplingKeys.length).map((q) => q.samplingKeys[0]) ?? turn.localKeys;
  }
  turn.tier = result?.tier;
  turn.tools = [...new Set((result?.toolResults || []).map((t) => t.name).filter(Boolean))];
  turn.steps = result?.steps ?? null;
  turn.finishedAt = new Date().toISOString();
}

async function chatSend({ sessionId, text, modelId, permMode, routeMode, images, files, allowCloudImages }) {
  turnSeq += 1;
  currentTurn.id = turnSeq;
  currentTurn.label = String(text || "").slice(0, 70);
  const turn = { id: turnSeq, label: currentTurn.label, startedAt: new Date().toISOString(), requests: [], localCalls: 0, cloudCalls: 0 };
  turns.push(turn);
  if (turns.length > 20) turns.shift();
  const { isLocalModelEntry: isLocalEntry } = electron("local-model.cjs");
  const adaptersMod = electron("engine/adapters.cjs");
  const engine = electron("engine/index.cjs");
  const memoryMod = electron("engine/memory.cjs");
  const historyMod = electron("engine/history.cjs");

  const pickIds = [modelId, settings.get().models?.fallbackOrder ?? []].flat().filter(Boolean);
  const entries = [];
  for (const id of pickIds) {
    const sec = keystore.secret(id);
    if (sec && !entries.some((e) => e.id === sec.id)) entries.push(sec);
  }
  if (!entries.length) throw new Error("No model configured — add one under Models.");
  const session = sessions.get(sessionId);
  const ctl = new AbortController();
  aborts.set(sessionId, ctl);
  const send = (payload) => publish(`chat:${sessionId}`, payload);

  const firstIsLocal = isLocalEntry(entries[0]);
  const localCaps = firstIsLocal
    ? { maxResultChars: historyMod.LOCAL_HISTORY_RESULT_CHARS, maxTurnChars: historyMod.LOCAL_HISTORY_TURN_CHARS }
    : {};
  const history = memoryMod.buildHistoryFromSessionWithSummary(session?.msgs ?? [], {
    summary: session?.summary ?? "", includeToolMessages: true, keepRecent: 60, ...localCaps,
  });
  const ctx = agentContext(sessionId);
  const adapters = adaptersMod.createLiveAdapters({
    entries, settings, ctx, stores, sessionId, signal: ctl.signal,
    allowCloudImages: typeof allowCloudImages === "boolean" ? allowCloudImages : session?.allowCloudImages === true,
  });
  const localTarget = (ctx.roleEntry("local") || entries.find((e) => isLocalEntry(e)) || null);
  const probed = await adaptersMod.probeContextTokens(entries[0]).catch(() => null);
  const probedLocal = localTarget && localTarget !== entries[0]
    ? await adaptersMod.probeContextTokens(localTarget).catch(() => null)
    : null;
  try {
    const result = await engine.runTurn({
      ...adapters,
      history,
      convSummary: session?.summary ?? "",
      userText: text,
      mode: permMode || settings.get().permissionMode || "ask",
      entries,
      primaryId: entries[0].id,
      sessionId,
      settings,
      ctx,
      contextTokens: probed || undefined,
      localContextTokens: probedLocal || undefined,
      signal: ctl.signal,
      images,
      files,
      routeMode: ["auto", "web", "self"].includes(routeMode) ? routeMode : "self",
      onEvent: (e) => { if (!ctl.signal.aborted) send(e); },
    });
    tallyTurn(turn, result);
    return { ok: true, ...result };
  } catch (err) {
    tallyTurn(turn, {});
    turn.error = String(err?.message ?? err).slice(0, 200);
    if (ctl.signal.aborted) return { ok: false, aborted: true, text: "", toolResults: [] };
    throw err;
  } finally {
    aborts.delete(sessionId);
    send({ done: true });
    try { sessions.flush(); } catch { /* preview */ }
  }
}

// ---------------------------------------------------------------- seed
async function seed() {
  // The demo endpoints bind ephemeral ports, so repoint the saved entries on EVERY start
  // (a reused --data dir keeps its settings/models but gets live URLs).
  MODELS.local = "swift-qwen4-35b-a3b-iq3";
  MODELS.proxy = "qwen/qwen3.8-27b";
  const [local, proxy] = await Promise.all([startProvider("local", 8080).ready, startProvider("proxy", 20128).ready]);
  providers = [local, proxy];
  const localUrl = `http://127.0.0.1:${local.srv.address().port}/v1`;
  const proxyUrl = `http://127.0.0.1:${proxy.srv.address().port}/v1`;
  for (const e of keystore.list()) {
    if (e.name === DEMO_LOCAL_NAME) keystore.save({ ...keystore.secret(e.id), url: localUrl });
    if (e.name === DEMO_PROXY_NAME) keystore.save({ ...keystore.secret(e.id), url: proxyUrl });
  }
  if (keystore.list().length) return;
  // The real classifier is what decides local vs cloud; these entries cover all three shapes:
  // an explicit local engine, a localhost PROXY (local host, cloud policy), and a remote cloud id.
  const eLocal = keystore.save({ name: DEMO_LOCAL_NAME, url: localUrl, protocol: "openai", model: MODELS.local, apiKey: "", local: true, costTier: "local", supportsVision: true, toolMode: "auto" });
  const eProxy = keystore.save({ name: DEMO_PROXY_NAME, url: proxyUrl, protocol: "openai", model: MODELS.proxy, apiKey: "demo-key", local: false, costTier: "free", toolMode: "auto" });
  const ePlanner = keystore.save({ name: "Planner (cloud)", url: "https://generativelanguage.googleapis.com/v1beta", protocol: "gemini", model: "gemini-2.5-flash", apiKey: "", local: false, costTier: "free" });

  settings.set({
    models: { pick: eProxy.id, fallbackOrder: [eLocal.id, ePlanner.id] },
    pipeline: { rounds: 2, maxSteps: 6, strategy: "local-first", roles: { chat: eProxy.id, planner: ePlanner.id, coder: eProxy.id, local: eLocal.id, verifier: "" }, subagents: { enabled: true, max: 1 } },
    permissionMode: "auto",
    fullAccess: true,
    routing: { mode: "self" },
    webconsult: { enabled: false },
    projects: { current: projectDir },
  });

  // A demo repo so tools have something real to read/write and checkpoints have a git root.
  fs.writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({ name: "preview-demo", version: "1.0.0", main: "src/index.js" }, null, 2));
  fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, "src", "index.js"), "function add(a, b) {\n  return a - b; // bug: should be +\n}\n\nmodule.exports = { add };\n");
  fs.writeFileSync(path.join(projectDir, "src", "index.test.js"), "const assert = require(\"node:assert\");\nconst { add } = require(\"./index.js\");\nassert.strictEqual(add(2, 3), 5);\nconsole.log(\"ok\");\n");
  fs.writeFileSync(path.join(projectDir, "KETCODE.md"), "# Preview project\n\nA deliberately small repo with one bug, so the tool loop has real work to do.\n");
  const git = (args) => spawnSync("git", args, { cwd: projectDir, encoding: "utf8" });
  git(["init", "-q"]);
  git(["config", "user.email", "preview@localhost"]);
  git(["config", "user.name", "KetCode preview"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "preview seed"]);

  const now = Date.now();
  const mk = (mode, title, msgs) => {
    const s = sessions.create({ mode, title });
    sessions.save({ ...s, msgs, createdAt: now - 1000, updatedAt: now });
    return s;
  };
  mk(0, "Local vs cloud: read me first", [
    { r: "u", text: "what should I type to check the local/cloud split?", t: now - 5000 },
    { r: "b", text: [
      "Two turns, in this order:",
      "",
      "1. `list what files are in the folder` — no override, so the harness picks the **local** tier. The Local entry answers, with the llama.cpp sampling keys attached.",
      "2. `use coder, list what files are in the folder` — the harness override repoints the turn at **Coder (local proxy)**. The local engine must not be called even once.",
      "",
      "Then open `/harness.json`. Each turn records the tier, the tools that actually ran, and which endpoint answered. `electron/local-model.cjs` is what decides local vs cloud — the badges in Settings → Models are the same classification, not a label you typed.",
      "",
      "Nothing here is a recording: the tool loop reads and writes the demo repo at `/tmp/ket-preview-proj-*`, and checkpoints are real git commits you can undo from the diff card.",
    ].join("\n"), t: now - 4000 },
  ]);
  mk(0, "Fix the add() bug", [
    { r: "u", text: "add(2, 3) returns -1. fix it and run the test", t: now - 90000 },
    { r: "b", text: "Read `src/index.js`, changed `-` to `+`, ran `node src/index.test.js` → ok. The bug was the operator; nothing else in the file needed touching.", t: now - 88000, toolReceipt: "read_file src/index.js · edit_file src/index.js · run_command node src/index.test.js" },
  ]);
  mk(0, "Add a preview note", [{ r: "u", text: "create a preview note file with the turn facts", t: now - 60000 }]);
  mk(1, "Spaced repetition for finals", [
    { r: "u", text: "quiz me on Big-O from my materials", t: now - 50000 },
    { r: "b", text: "Round 1 — what is the complexity of binary search, and why?\n\nSay it back before you flip the card.", t: now - 49000 },
  ]);
  mk(2, "Rough day", [{ r: "u", text: "today felt like nothing got finished", t: now - 20000 }]);
  mk(3, "Weekly review", [{ r: "u", text: "how did the week go?", t: now - 10000 }]);

  try {
    study.addMaterial({ title: "Algorithms — search", kind: "notes", body: "Binary search halves the range each step: O(log n) comparisons on sorted input. Linear search is O(n)." });
    study.addCards([{ q: "Complexity of binary search?", a: "O(log n)" }, { q: "Complexity of linear search?", a: "O(n)" }], null);
    study.startSession({ topic: "Algorithms", minutes: 25 });
  } catch { /* study store seeds itself */ }
  console.log(`[preview] seeded data dir: ${dataDir}`);
  console.log(`[preview] demo repo:       ${projectDir}`);
}

// ---------------------------------------------------------------- api
const H = {}; // "ns.method" -> (...args) => any

H["models.list"] = () => keystore.list();
H["models.save"] = (entry) => { const r = keystore.save(entry); publish("models", keystore.list()); return r; };
H["models.delete"] = (id) => { keystore.remove(id); publish("models", keystore.list()); return { ok: true }; };
H["models.accountsList"] = (id) => keystore.listAccounts(id);
H["models.accountAdd"] = ({ id, name, apiKey }) => keystore.addAccount(id, { name, apiKey });
H["models.accountRemove"] = ({ id, accountId }) => keystore.removeAccount(id, accountId);
H["models.accountSelect"] = ({ id, accountId }) => keystore.selectAccount(id, accountId);
H["models.fetchList"] = (cfg) => electron("providers.cjs").fetchModels(cfg);
H["models.test"] = (cfg) => electron("providers.cjs").testModel(cfg);
H["models.setupRoles"] = ({ sourceId, defs }) => {
  const src = keystore.secret(sourceId);
  if (!src) return { ok: false, error: "source model not found" };
  const out = {};
  for (const [role, patch] of Object.entries(defs || {})) {
    const saved = keystore.save({ ...src, id: "", name: String(patch?.name || `${role} model`), ...(patch?.url ? { url: patch.url } : {}), ...(patch?.model ? { model: patch.model } : {}) });
    out[role] = saved.id;
  }
  settings.set({ pipeline: { ...settings.get().pipeline, roles: { ...settings.get().pipeline.roles, ...out } } });
  return { ok: true, roles: out };
};

H["sessions.list"] = (mode) => sessions.list(mode);
H["sessions.get"] = (id) => sessions.get(id);
H["sessions.save"] = (s) => { const r = sessions.save(s); publish("sessions", { id: s?.id }); return r; };
H["sessions.create"] = (opts) => sessions.create(opts || {});
H["sessions.delete"] = (id) => sessions.delete(id);
H["sessions.undoDelete"] = (id) => sessions.undoDelete(id);
H["sessions.purge"] = (id) => sessions.purge(id);
H["sessions.search"] = (q) => sessions.search(q);

H["memory.profileGet"] = () => electron("engine/memory.cjs").readProfile({ dataDir });
H["memory.profileSave"] = (text) => electron("engine/memory.cjs").setProfileText(text, { dataDir });
H["memory.profileDelete"] = (payload) => {
  const m = electron("engine/memory.cjs");
  if (payload?.id) return m.removeProfileEntry(payload.id, { dataDir });
  return m.setProfileText("", { dataDir });
};
H["memory.facts"] = () => Object.entries(memory.data || {}).filter(([, v]) => v && (v.key || v.text)).map(([k, v]) => ({ id: k, key: v.key ?? k, text: v.text ?? "", scope: v.scope ?? "global" }));
H["memory.forget"] = (key) => { try { memory.delete(String(key ?? "")); return { ok: true }; } catch (e) { return { ok: false, error: String(e?.message ?? e) }; } };

H["tasks.current"] = () => {
  try {
    const dir = settings.get().projects.current || projectDir;
    const file = path.join(dir, ".ket", "current-plan.json");
    return { ok: true, ledger: JSON.parse(fs.readFileSync(file, "utf8")), file };
  } catch (e) {
    return { ok: false, error: String(e?.code || e?.message || e) };
  }
};

H["chat.send"] = async (payload) => chatSend(payload || {});
H["chat.stop"] = (sessionId) => { try { aborts.get(sessionId)?.abort(); } catch { /* none */ } return { ok: true }; };

H["approvals.respond"] = ({ id, granted }) => { approvals.get(id)?.(granted === true); return { ok: true }; };

for (const [m, fn] of [
  ["snapshot", () => routine.snapshot()],
  ["done", (id) => routine.doneTask(id)],
  ["undoDone", (id) => routine.undoDone(id)],
  ["addTask", (input) => routine.addTask(input)],
  ["updateTask", (id, patch) => routine.updateTask(id, patch)],
  ["deleteTask", (id) => routine.deleteTask(id)],
  ["deleteTemplate", (id) => routine.deleteTemplate(id)],
  ["applyProposal", () => routine.applyProposal()],
  ["dismissProposal", () => { routine.setProposal(null); return { ok: true }; }],
  ["configGet", () => routine.getConfig()],
  ["configSet", (patch) => routine.setConfig(patch)],
  ["configReset", () => routine.resetConfig()],
  ["clearSample", () => routine.clearSample()],
  ["claimJudge", () => ({ ok: false, error: "claim judging needs a live model (not the preview demo)" })],
  ["claimApply", ({ taskId, category } = {}) => routine.claimTask(taskId, category)],
]) H[`routine.${m}`] = fn;

for (const [m, fn] of [
  ["snapshot", () => study.snapshot()],
  ["configGet", () => study.getConfig()],
  ["configSet", (patch) => study.setConfig(patch)],
  ["startSession", (input) => study.startSession(input ?? {})],
  ["endSession", (input) => study.endSession(input ?? {})],
  ["addMaterial", (input) => study.addMaterial(input ?? {})],
  ["updateMaterial", (id, patch) => study.updateMaterial(id, patch)],
  ["deleteMaterial", (id) => study.deleteMaterial(id)],
  ["addCards", ({ items, materialId }) => study.addCards(items ?? [], materialId)],
  ["deleteCard", (id) => study.deleteCard(id)],
  ["gradeCard", ({ id, quality }) => study.gradeCard(id, quality)],
  ["dueCards", () => study.dueCards()],
  ["addSummary", (input) => study.addSummary(input ?? {})],
  ["extractPdf", () => ({ ok: false, error: "PDF extraction needs a real file" })],
]) H[`study.${m}`] = fn;

H["alerts.list"] = () => alerts.pending();
H["alerts.create"] = (input) => alerts.create(input);
H["alerts.cancel"] = (id) => alerts.cancel(id);
H["alerts.done"] = (id) => alerts.done(id);
H["alerts.snooze"] = (id, min) => alerts.snooze(id, min);

H["settings.get"] = () => settings.get();
H["settings.set"] = (patch) => { const next = settings.set(patch); publish("settings", next); return next; };
H["settings.resetRoutine"] = () => routine.resetConfig();

H["safestate.list"] = () => safe.list();
H["safestate.snapshot"] = ({ label } = {}) => safe.snapshot({ label: label || "manual" });
H["safestate.rollback"] = ({ snapshotId } = {}) => safe.rollback({ snapshotId, captureDebug: true });
H["safestate.relaunch"] = () => ({ ok: false, error: "relaunch is an Electron action; the preview server keeps running" });

H["cleaner.scan"] = () => ({ ok: true, report: [] });
H["cleaner.clean"] = () => ({ ok: true, report: [] });
H["power.schedule"] = () => ({ ok: false, error: "power actions are disabled in the UI preview" });
H["power.cancel"] = () => ({ ok: true });
H["voice.status"] = () => ({ available: false, downloading: false, pct: null, modelDir: null });
H["voice.ensureModel"] = () => ({ ok: false, error: "the offline whisper model is not downloaded in the preview" });
H["voice.transcribe"] = () => ({ error: "voice input is not available in the UI preview" });
H["voice.transcribeLocal"] = () => ({ error: "voice input is not available in the UI preview" });
H["webconsult.ask"] = () => ({ ok: false, reason: "no web-consult windows in the UI preview" });
H["webconsult.login"] = () => ({ ok: false, error: "no web-consult windows in the UI preview" });
H["webconsult.list"] = () => ({ services: [] });
H["webpool.status"] = () => webPool.status();
H["webpool.setEnabled"] = ({ id, v }) => webPool.setEnabled(id, v);
H["webpool.setCap"] = ({ id, n }) => webPool.setCap(id, n);
H["webpool.signIn"] = ({ id }) => ({ ok: false, error: `sign-in needs a real window (${id})` });
H["webdrop.save"] = () => ({ ok: false, error: "webdrop is not wired in the UI preview" });
H["webdrop.open"] = () => ({ ok: false, error: "webdrop is not wired in the UI preview" });
H["webgen.diff"] = () => ({ ok: false, error: "no staged web output in the preview" });
H["webgen.apply"] = () => ({ ok: false, error: "no staged web output in the preview" });
H["webgen.discard"] = () => ({ ok: true });
H["webgen.sent"] = () => ({ ok: false, error: "no staged web output in the preview" });
H["webimage.get"] = () => ({ dataUrl: "" });
H["selfreview.status"] = () => ({ jobs: [] });
H["selfreview.notes"] = () => [];
H["selfreview.run"] = () => ({ ok: false, error: "self review needs a live web AI" });
H["selfreview.apply"] = () => ({ ok: false, error: "self review needs a live web AI" });
H["selfreview.rollback"] = () => ({ ok: false, error: "self review needs a live web AI" });
H["selfreview.deleteNote"] = () => ({ ok: true });
H["selfimprove.status"] = () => ({ hasSource: false, customRenderer: false, lastGood: false, work: [], health: {} });
H["selfimprove.start"] = () => ({ ok: false, error: "self-improve is disabled in the UI preview" });
H["selfimprove.preview"] = () => ({ ok: false, error: "self-improve is disabled in the UI preview" });
H["selfimprove.apply"] = () => ({ ok: false, error: "self-improve is disabled in the UI preview" });
H["selfimprove.discard"] = () => ({ ok: true });
H["selfimprove.revert"] = () => ({ ok: true });
// Mirrors the main-process handler: user skills dir + project skills + plugin commands.
H["skills.list"] = () => {
  try {
    const skCfg = settings.get().skills ?? {};
    if (skCfg.enabled === false) return [];
    const { loadSkills, resolveSkillsDir } = electron("engine/skills.cjs");
    const homeDir = os.homedir();
    const proj = settings.get().projects.current || projectDir;
    let pluginState = { plugins: [], commands: new Map() };
    try {
      pluginState = electron("plugins.cjs").loadAll({ pluginsDir: path.join(dataDir, "plugins"), disabled: settings.get().plugins?.disabled ?? [] });
    } catch { /* plugins are optional */ }
    const rows = loadSkills({ workspaceDir: proj, homeDir, skillsDir: resolveSkillsDir(skCfg.directory, homeDir) })
      .map((x) => ({ name: x.name, description: x.description, category: x.category || "", source: x.source, tags: x.tags || [] }));
    for (const c of pluginState.commands?.values ? [...pluginState.commands.values()] : []) {
      if (c && c.name && !rows.some((r) => r.name === c.name)) rows.push({ name: c.name, description: c.description || "slash command", category: "command", source: c.source || "command", tags: [] });
    }
    return rows;
  } catch { return []; }
};
H["plugins.list"] = () => [];
H["plugins.install"] = () => ({ ok: false, error: "plugin install needs a folder picker (Electron)" });
H["plugins.remove"] = () => ({ ok: false, error: "no plugins are installed in the preview" });
H["plugins.mcpStart"] = () => ({ ok: false, error: "no MCP servers in the preview" });
H["plugins.mcpStop"] = () => ({ ok: true });
H["checkpoints.make"] = ({ projectDir: pd } = {}) => checkpoints.make(pd || projectDir, "preview");
H["checkpoints.undo"] = ({ projectDir: pd, sessionId } = {}) => checkpoints.undo(pd || projectDir, sessionId);
H["checkpoints.has"] = (sessionId) => checkpoints.has(sessionId);
H["app.info"] = () => ({
  version: JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version,
  dataDir, projectDir: settings.get().projects?.current || projectDir,
  blockedRequests: 0, rendererCustom: false, plugins: 0, sttAvailable: false,
});
H["app.listProjectFiles"] = () => { try { return electron("tools.cjs").walk(settings.get().projects?.current || projectDir, { limit: 400 }) ?? []; } catch { return []; } };
H["app.openDataFolder"] = () => ({ ok: false, error: `data dir: ${dataDir} (open it yourself in the preview)` });
H["app.pickFolder"] = () => ({ ok: false, canceled: true });
H["app.setPermissionMode"] = (mode) => settings.set({ permissionMode: mode });
H["smoke.report"] = () => ({ ok: true });

// orchestrator: reuse the real IPC wiring with a fake ipcMain + fake window
function registerOrchestrator() {
  try {
    const handlers = new Map();
    const fakeIpc = { handle: (ch, fn) => handlers.set(ch, fn), on: () => {} };
    const fakeApp = { getAppPath: () => ROOT, getPath: () => dataDir, getVersion: () => "preview" };
    const fakeWin = { isDestroyed: () => false, webContents: { send: (ch, payload) => { if (ch === "orchestrator:event") publish("orchestrator", payload); } } };
    electron("orchwiring.cjs").registerOrchestratorIpc({
      ipcMain: fakeIpc,
      stores: { ...stores, webConsult: { ask: async () => ({ ok: false, reason: "no web windows in the preview" }) } },
      app: fakeApp,
      agentContext: (sid) => agentContext(sid),
      getWindow: () => fakeWin,
    });
    H["orchestrator.run"] = (payload) => handlers.get("orchestrator:run")?.(null, payload);
    H["orchestrator.stop"] = (runId) => handlers.get("orchestrator:stop")?.(null, runId);
    return true;
  } catch (e) {
    console.warn("[preview] orchestrator wiring unavailable:", e.message);
    H["orchestrator.run"] = () => ({ ok: false, error: "orchestrator unavailable in this preview" });
    H["orchestrator.stop"] = () => ({ ok: true });
    return false;
  }
}

// ---------------------------------------------------------------- http
function buildUiPage(surface) {
  const distDir = path.join(ROOT, "dist");
  if (!fs.existsSync(path.join(distDir, "app.js"))) {
    console.log("[preview] dist/app.js missing — building the renderer");
    spawnSync(process.execPath, [path.join(ROOT, "scripts", "build-renderer.cjs")], { cwd: ROOT, stdio: "inherit" });
  }
  fs.copyFileSync(path.join(ROOT, "scripts", "preview-bridge.js"), path.join(distDir, "preview-bridge.js"));
  fs.writeFileSync(
    path.join(distDir, "preview-manifest.js"),
    `// generated by scripts/ui-preview.cjs from electron/preload.cjs\nwindow.__BRIDGE_MANIFEST__ = ${JSON.stringify(surface, null, 1)};\n`
  );
  const html = fs.readFileSync(path.join(ROOT, "src", "index.html"), "utf8")
    .replace(/<script src="app\.js"><\/script>/, '<script src="preview-manifest.js"></script>\n<script src="preview-bridge.js"></script>\n<script src="app.js"></script>');
  fs.writeFileSync(path.join(distDir, "ui.html"), html);
  return html.includes("preview-bridge.js");
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2", ".map": "application/json" };

function serveFile(res, file) {
  const distDir = path.join(ROOT, "dist");
  const abs = path.resolve(file);
  if (!abs.startsWith(distDir) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) { res.writeHead(404).end("not found"); return; }
  res.writeHead(200, { "content-type": MIME[path.extname(abs)] || "application/octet-stream", "cache-control": "no-store" });
  fs.createReadStream(abs).pipe(res);
}

async function main() {
  const surface = readBridgeSurface();
  await seed();
  registerOrchestrator();
  const uiOk = buildUiPage(surface);
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/__api" && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", async () => {
        let out;
        try {
          const { call, args } = JSON.parse(raw || "{}");
          const fn = H[call];
          if (!fn) {
            console.warn(`[preview] unimplemented bridge call: ${call}`);
            out = { result: /^get$|list|snapshot|status|notes|facts/.test(String(call)) ? (call.endsWith(".list") ? [] : {}) : { ok: true } };
          } else {
            out = { result: await fn(...(Array.isArray(args) ? args : [])) };
          }
        } catch (e) {
          out = { __error: String(e?.message ?? e) };
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(out, (k, v) => (typeof v === "function" ? undefined : v)) ?? "{}");
      });
      return;
    }
    if (u.pathname === "/__sse") {
      const topic = u.searchParams.get("topic") || "app";
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      // Named event on purpose: a plain data frame arrives as "message", which the bridge
      // forwards to every listener (a boot-time onNavigate would then switch tabs).
      res.write(`event: hello\ndata: ${JSON.stringify({ hello: topic })}\n\n`);
      if (!topics.has(topic)) topics.set(topic, new Set());
      topics.get(topic).add(res);
      req.on("close", () => topics.get(topic)?.delete(res));
      return;
    }
    if (u.pathname === "/harness.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        localModelAuthority: "electron/local-model.cjs is the single classifier: isLocalModelEntry() drives providers, adapters, context, subagents and cloud-pool",
        note: "Every demo-provider request, in order. The LOCAL entry must receive llama.cpp-only keys; the localhost PROXY must never receive them, and must not be called at all when the user typed 'use coder'.",
        entries: keystore.list().map((e) => ({ id: e.id, name: e.name, url: e.url, model: e.model, local: e.local, classifiedLocal: require(path.join(ROOT, "electron", "local-model.cjs")).isLocalModelEntry(e) })),
        turns: turns.map((t) => ({
          id: t.id, label: t.label, tier: t.tier, steps: t.steps ?? null, tools: t.tools ?? [], error: t.error ?? null,
          localCalls: t.localCalls, cloudCalls: t.cloudCalls, requests: t.requests,
          verdict: /use coder|don.t use qwen|\bcoder\b/i.test(t.label)
            ? (t.localCalls === 0 ? "PASS: the override held — the local engine was never called" : `FAIL: ${t.localCalls} local call(s) despite the override`)
            : (t.localCalls > 0 ? "local participated (no override in this prompt)" : "cloud only"),
        })),
        requests: providers.flatMap((p) => p.log).sort((a, b) => String(a.at).localeCompare(String(b.at))),
      }, null, 2));
      return;
    }
    if (u.pathname === "/" || u.pathname === "/index.html") { serveFile(res, path.join(ROOT, "dist", "ui.html")); return; }
    const rel = path.join(ROOT, "dist", decodeURIComponent(u.pathname).replace(/^\/+/, ""));
    serveFile(res, rel);
  });
  srv.listen(PORT, "0.0.0.0", () => {
    console.log(`\nKetCode UI preview → http://localhost:${PORT}   (bind 0.0.0.0, framing allowed)`);
    console.log(`  bridge: ${surface.calls.length} calls + ${surface.subscribes.length} subscriptions parsed from electron/preload.cjs${uiOk ? "" : "  [WARN bridge not injected]"}`);
    console.log(`  data:   ${dataDir}${KEEP ? "  (--keep: reused)" : "  (throwaway)"}`);
    console.log(`  repo:   ${projectDir}`);
    console.log(`  models: local → 127.0.0.1:${portOf("local")} (${MODELS.local})   proxy → 127.0.0.1:${portOf("proxy")} (${MODELS.proxy})`);
    console.log(`  harness: http://localhost:${PORT}/harness.json\n`);
  });
  const bye = () => {
    if (!KEEP) { try { fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(projectDir, { recursive: true, force: true }); } catch { /* best effort */ } }
    process.exit(0);
  };
  process.on("SIGINT", bye);
  process.on("SIGTERM", bye);
}

if (require.main === module) main();
module.exports = { readBridgeSurface, H, planReply, chatSend, agentContext, stores, requestApproval };
