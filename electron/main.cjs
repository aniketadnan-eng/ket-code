// KetCode V5 — main process. Clean-room KetCode product: local data only, no telemetry,
// no auto-update, and no outbound traffic at boot (the network guard refuses and counts
// every non-loopback request; huggingface.co is allowed only after the user consents to
// downloading the offline voice model). The keystore is the ONE source of truth for models.
const { app, BrowserWindow, ipcMain, safeStorage, powerMonitor, Notification, dialog, session } = require("electron");
const path = require("node:path");
const fs = require("node:fs");

const isSelftest = process.argv.includes("--selftest");
const isSmoke = process.argv.includes("--smoke");

function dataDir() {
  const override = process.env.KETCODE_DATA_DIR;
  if (override) return override;
  if (isSelftest || isSmoke) {
    const dir = path.join(app.getPath("temp"), `ketcode-selftest-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  return app.getPath("userData");
}

const state = { window: null, overlay: null, ready: false, consoleErrors: [], quitting: false, lastSeen: Date.now(), startedAt: Date.now(), memTurns: new Map() };
const aborts = new Map();          // sessionId -> AbortController
const summaryTimers = new Map();   // sessionId -> deferred background-summary timer (local model)
const approvals = new Map();       // id -> {resolve, timer}
let stores = null;                 // all stores, set in whenReady

// ---------------------------------------------------------------- stores
const _lazyCache = {};
function getStudy() { return (_lazyCache.study ??= require("./study.cjs")); }
function getVoice() { return (_lazyCache.voice ??= require("./voice.cjs")); }
function getAhaboard() { return (_lazyCache.ahaboard ??= require("./ahaboard.cjs")); }
function getWebgen() { return (_lazyCache.webgen ??= require("./webgen.cjs")); }
function getPdftext() { return (_lazyCache.pdftext ??= require("./pdftext.cjs")); }

function initStores(dir) {
  const { Settings } = require("./settings.cjs");
  const { Keystore, memorySafe } = require("./keystore.cjs");
  const { SessionStore } = require("./sessions.cjs");
  const { RoutineStore } = require("./routine.cjs");
  const { AlertStore } = require("./alerts.cjs");
  const { CronStore } = require("./cron.cjs");
  const { StudyStore } = getStudy();
  const { CoachStore } = require("./coach.cjs");
  const { SafeState } = require("./safestate.cjs");
  const { NotificationQueue, withQuietRetry } = require("./notify.cjs");
  const ketlog = require("./ketlog.cjs");
  const { Memory } = require("./tools.cjs");
  const { SelfImprove } = require("./selfimprove.cjs");
  const { UsageStore } = require("./usage.cjs");
  const { Checkpoints } = require("./checkpoints.cjs");
  const { WebConsult } = require("./webconsult.cjs");
  const { WebPool } = require("./webpool.cjs");
  const settings = new Settings(dir);
  const keystore = new Keystore(dir, { safe: safeStorage.isEncryptionAvailable() ? safeStorage : memorySafe() });
  const sessions = new SessionStore(dir);
  const routine = new RoutineStore(dir);
  const alerts = new AlertStore(dir, { settings });
  const cron = new CronStore(dir);
  const memory = new Memory(dir);
  const selfimprove = new SelfImprove({ appPath: app.getAppPath(), userData: dir, rendererVersion: app.getVersion() });
  const usage = new UsageStore(dir);
  const checkpoints = new Checkpoints(dir);
  const webConsult = new WebConsult(dir, {
    makeWindow: makeConsultWindow,
  });
  // V5.14 web pool: one hidden window per service, shared persist:consult session, so
  // different services can work in parallel while each service stays serialised+paced.
  const webPool = new WebPool(dir, {
    createConsult: () => new WebConsult(dir, { makeWindow: makeConsultWindow }),
  });
  // V5.14.4: self review — Ket sends itself to a web AI for a review + tweaks,
  // waits patiently for the slow reply, and gates + applies the tweaks on itself
  const { SelfReview } = require("./selfreview.cjs");
  const selfreview = new SelfReview({ appPath: app.getAppPath(), dataDir: dir });
  // V5.14.3 Phase 2: the KeT Study store (focus sessions, materials, flashcards, progress)
  const study = new StudyStore(dir);
  // V5.16: the coach — question packets, Elo, personality traits, chess ladder
  const coach = new CoachStore(dir);
  study.setConfig(settings.get().study ?? {}); // settings stay the source of truth at boot
  // V5.14.3 Phase 3: safe-state snapshots + one-click rollback
  const safe = new SafeState(dir, { keep: settings.get().safestate.keep ?? 10 });
  // V5.14.3 Phase 1: EVERY user-facing card goes through one rate-limited, deduped,
  // priority-tiered queue — Ket never bombards the user again
  const nCfg = settings.get().notifications ?? {};
  const notify = new NotificationQueue({
    maxPerMin: nCfg.maxPerMin ?? 6,
    minGapMs: nCfg.minGapMs ?? 1200,
    dedupeMs: (nCfg.dedupeSec ?? 60) * 1000,
    log: (e) => { try { ketlog.logEvent(dir, e); } catch { /* logging must never break delivery */ } },
  });
  return { dir, settings, keystore, sessions, routine, alerts, cron, memory, selfimprove, usage, checkpoints, webConsult, webPool, selfreview, study, coach, safe, notify, withQuietRetry, ketlog };
}

/** One hidden, persistent-session browser window for driving the web AI chats. */
function makeConsultWindow() {
  const { BrowserWindow, session } = require("electron");
  // V5.14.6: exempt the consult session BEFORE the window exists — the network guard
  // fires on the session's FIRST navigation, and a consultSession still unset at that
  // moment blocked the very first load with ERR_FAILED (-2).
  state.consultSession = session.fromPartition("persist:consult");
  const w = new BrowserWindow({
    width: 1100, height: 800, show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, partition: "persist:consult", backgroundThrottling: false },
  });
  state.consultSession = w.webContents.session;
  w.on("close", (e) => { if (!state.quitting) { e.preventDefault(); w.hide(); } });
  // V5.14.13: "ghost" mode. A show:false window reports visibilityState "hidden" and may pause
  // Gemini's image rendering. While consulting, the window is shown without focus, at 1% opacity,
  // off the taskbar and ignoring the mouse. show() = fully visible (captcha/login), hide() = ghost again.
  {
    const origShow = w.show.bind(w), origHide = w.hide.bind(w);
    let userShown = false, idleTimer = null;
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { try { if (!userShown && !w.isDestroyed()) origHide(); } catch { /* gone */ } }, 10 * 60 * 1000);
      if (idleTimer.unref) idleTimer.unref();
    };
    w.ketGhost = () => {
      if (userShown || w.isDestroyed()) return;
      try { w.setOpacity(0.01); w.setSkipTaskbar(true); w.setIgnoreMouseEvents(true); w.showInactive(); } catch { /* gone */ }
      armIdle();
    };
    w.show = () => {
      userShown = true; clearTimeout(idleTimer);
      try { w.setIgnoreMouseEvents(false); w.setOpacity(1); w.setSkipTaskbar(false); } catch { /* gone */ }
      origShow();
    };
    w.hide = () => {
      userShown = false;
      try { origHide(); } catch { /* gone */ }
      w.ketGhost();
    };
  }
  return w;
}

// ---------------------------------------------------------------- network guard
const NET_ALLOWED_WHEN_CONSENTED = [/^([a-z0-9-]+\.)*huggingface\.co$/, /^cdn\.jsdelivr\.net$/];
const BLOCKED = { count: 0 };
function attachNetworkGuard() {
  app.on("session-created", (ses) => {
    ses.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
      let host = "?";
      try { host = new URL(details.url).hostname; } catch { /* malformed */ }
      if (host === "127.0.0.1" || host === "localhost" || host === "::1") return callback({});
      // the web-consult browser session is a real browser: exempt it (user logs in and drives it)
      if (state.consultSession && ses === state.consultSession) return callback({});
      if (stores) {
        const consented = stores.settings.get().voice.modelConsented === true;
        if (consented && NET_ALLOWED_WHEN_CONSENTED.some((re) => re.test(host))) return callback({});
      }
      BLOCKED.count += 1;
      if (process.env.KETCODE_BLOCK_NET !== "0") return callback({ cancel: true });
      callback({});
    });
  });
}

// ---------------------------------------------------------------- overlay
const OVERLAY_SIZE = { w: 480, h: 200 };
const OVERLAY_COLLAPSED = { w: 56, h: 56 };
function positionOverlay(win, size) {
  const display = require("electron").screen.getPrimaryDisplay();
  // top-RIGHT corner of the work area — where the user wants it
  return {
    width: size.w, height: size.h,
    x: Math.round(display.workArea.x + display.workArea.width - size.w - 16),
    y: display.workArea.y + 4,
  };
}
function showOverlay(card) {
  if (!state.overlay || state.overlay.isDestroyed()) {
    state.overlay = require("./windows.cjs").createOverlayWindow();
    // click-through by default: the transparent window must never eat mouse input
    // (this was the "can't scroll back up" bug); the card itself opts back in on hover.
    state.overlay.setIgnoreMouseEvents(true, { forward: true });
  }
  if (state.overlayCollapsed) collapseOverlay(false);
  // ALWAYS pin the window to the top-right corner at the right size (creation geometry is stale)
  try { state.overlay.setBounds(positionOverlay(state.overlay, state.overlayCollapsed ? OVERLAY_COLLAPSED : OVERLAY_SIZE)); } catch { /* gone */ }
  state.overlay.webContents.once("did-finish-load", () => state.overlay.webContents.send("overlay:set", card));
  state.overlay.webContents.send("overlay:set", card);
  state.overlay.showInactive();
}
function collapseOverlay(collapsed = true) {
  if (!state.overlay || state.overlay.isDestroyed()) return;
  state.overlayCollapsed = collapsed;
  try { state.overlay.setBounds(positionOverlay(state.overlay, collapsed ? OVERLAY_COLLAPSED : OVERLAY_SIZE)); } catch { /* gone */ }
  state.overlay.webContents.send("overlay:collapsed", collapsed);
}
function hideOverlay() {
  if (state.overlay && !state.overlay.isDestroyed()) state.overlay.hide();
}

// ---------------------------------------------------------------- approvals
function requestApproval({ name, args, tool, signal, sessionId = null }) {
  const win = state.window;
  const id = `ap-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  return new Promise((resolve) => {
    let timer;
    let settled = false;
    const onAbort = () => finish(false);
    const finish = (granted) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      approvals.delete(id);
      resolve(Boolean(granted));
    };
    timer = setTimeout(() => finish(false), 5 * 60000);
    approvals.set(id, { resolve: finish, timer });
    if (signal?.aborted) { finish(false); return; }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (!win || win.isDestroyed()) { finish(false); return; }
    win.webContents.send("approval:request", { id, name, args, tool, sessionId });
  });
}

// ---------------------------------------------------------------- agent turns
function agentContext(sessionId = null) {
  const { Memory } = require("./tools.cjs");
  return {
    projectDir: stores.settings.get().projects.current || app.getAppPath(),
    dataDir: stores.dir,
    sessions: stores.sessions,
    eventLogPath: require("node:path").join(stores.dir, "events.log"),
    settings: stores.settings,
    alerts: stores.alerts,
    routine: stores.routine,
    memory: stores.memory,
    memTurns: state.memTurns,
    study: stores.study,       // V5.14.3 Phase 2: the agent can drive the study dashboard
    safe: stores.safe,         // V5.14.3 Phase 3: snapshots on request
    cleaner: (() => { try { return require("./cleaner.cjs"); } catch { return null; } })(),
    dryRunPower: process.env.POWER_DRY_RUN === "1",
    alwaysAllowed: stores.settings.get().alwaysAllow ?? [],
    usage: stores.usage,
    dailyCap: stores.settings.get().models.dailyCap ?? 0,
    webConsult: stores.webConsult,
    webPool: stores.webPool,
    selfreview: stores.selfreview,   // V5.14.4: self_review / self_review_apply tools
    maintenance: require("./maintenance.cjs"),
    settings: stores.settings,
    toolMode: "auto",
    roleModelId: (role) => stores.settings.get().pipeline.roles?.[role] || "",
    // V5.14.7: a role holds a SAVED-MODEL ID; resolve it to the real entry (url + model + key)
    roleEntry: (role) => {
      const id = stores.settings.get().pipeline.roles?.[role];
      if (!id) return null;
      let e = null;
      try { e = stores.keystore.secret(id); } catch { e = null; }
      if (!e) console.warn("[ket] role " + role + ": saved model " + id + " not found, using the chat model");
      return e || null;
    },
    // Hermes upgrade: resolve a SAVED-MODEL BY NAME (e.g. "normal") so spawned sub-agents can be
    // explicitly routed to the cloud model regardless of which pipeline role is configured.
    resolveEntryByName: (name) => {
      const hit = (stores.keystore.list() ?? []).find(
        (e) => String(e.name ?? "").toLowerCase().trim() === String(name ?? "").toLowerCase().trim()
      );
      if (!hit) return null;
      try { return stores.keystore.secret(hit.id); } catch { return null; }
    },
    fullAccess: stores.settings.get().fullAccess === true,
    setProject: (abs) => {
      stores.settings.set({ projects: { current: abs } });
      try { require("./engine/workspace.cjs").clearWorkspaceCache(); } catch { /* optional */ }
    },
    // Keep approval cards tied to their own chat, so another chat never shows them.
    requestApproval: (req) => requestApproval({ ...(req || {}), sessionId: req?.sessionId ?? sessionId }),
  };
}

/**
 * Plugin MCP tools: start each configured server once (lazy, cached in state.mcp) and
 * return tool definitions + handlers in the shape Engine v2 accepts as extraTools.
 * Failures are skipped so a broken server never blocks a chat turn.
 */
async function ensurePluginMcpTools() {
  const plugins = state.plugins?.plugins ?? [];
  // Project `.mcp.json` is opt-in (settings.plugins.trustProjectMcp): a repo can change it.
  let projectServers = [];
  try {
    const cfg = stores.settings.get().plugins ?? {};
    if (cfg.trustProjectMcp === true) {
      const projectDir = stores.settings.get().projects.current || app.getAppPath();
      projectServers = require("./plugins.cjs").loadProjectMcp(projectDir);
    }
  } catch { projectServers = []; }
  if (!plugins.length && !projectServers.length) return [];
  if (!state.mcp) state.mcp = new Map();
  const { McpClient } = require("./mcp.cjs");
  const safeName = (v) => String(v).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40);
  const out = [];
  const pluginServers = plugins.flatMap((p) => Object.values(p.mcpServers || {}));
  const taken = new Set(pluginServers.map((s) => s.name));
  for (const s of projectServers) if (!taken.has(`project:${s.name}`) && !taken.has(s.name)) pluginServers.push({ ...s, name: s.name });
  for (const def of pluginServers) {
    let client = state.mcp.get(def.name);
      if (!client) {
        client = new McpClient({ ...def, timeoutMs: 15000 });
        try {
          await Promise.race([
            (async () => { await client.start(); await client.listTools(); })(),
            new Promise((_, rej) => { const t = setTimeout(() => rej(new Error("MCP server start timed out")), 5000); if (t.unref) t.unref(); }),
          ]);
          state.mcp.set(def.name, client);
        } catch {
          try { await client.stop(); } catch { /* already gone */ }
          continue;
        }
      }
      for (const t of client.tools || []) {
        const name = `mcp__${safeName(def.name)}__${safeName(t.name)}`;
        if (out.some((x) => x.name === name)) continue;
        out.push({
          name,
          description: `${t.description || "MCP tool"} (MCP server: ${def.name})`.slice(0, 500),
          inputSchema: t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object", properties: {} },
          handler: async (args) => {
            try {
              const res = await client.callTool(t.name, args || {});
              const text = McpClient.textOf(res);
              return {
                ok: res.isError !== true,
                text: text.slice(0, 20000),
                content: text.slice(0, 20000),
                ...(res.isError ? { error: text.slice(0, 500) || "MCP tool returned an error" } : {}),
              };
            } catch (e) {
              return { ok: false, error: String(e?.message ?? e) };
            }
          },
        });
      }
  }
  return out;
}

async function runChatTurn(event, { sessionId, mode: appMode, text, modelId, permMode, routeMode, images, files, allowCloudImages }) {
  // V5.14.5: REAL attachments (a pasted screenshot / PDF / note, up to 4, 8 MB each).
  // PDFs get their text extracted locally as well — a text-only path still works, and
  // local models get the content even when the web upload is refused. A copy of every
  // file is kept in data/webdrop/ as the record of what was sent.
  const uploadFiles = [];
  for (const f of (Array.isArray(files) ? files : []).slice(0, 4)) {
    if (!f || !f.name || !f.b64) continue;
    const clean = require("./webdrop.cjs").sanitizeName(f.name, "attachment");
    const buf = Buffer.from(String(f.b64), "base64");
    if (!buf.length || buf.length > 8 * 1024 * 1024) continue;
    const mime = String(f.mime || "application/octet-stream").slice(0, 80);
    const rec = { name: clean, mime, b64: String(f.b64), size: buf.length };
    if (mime === "application/pdf" || /\.pdf$/i.test(clean)) {
      try {
        const { extractText } = require("./pdftext.cjs");
        const r = extractText(buf);
        // PATCH 34 Job B: 20000-char per-PDF cap; a cut is marked, a failure is KEPT
        // (rec.textError) so the web layer can fail loudly instead of sending nothing.
        if (r.ok && r.text && r.text.trim()) {
          const full = String(r.text);
          rec.text = full.slice(0, 20000);
          if (full.length > 20000) rec.textCut = true;
        } else if (r && r.error) {
          rec.textError = String(r.error);
        }
      } catch (e) { rec.textError = String(e.message ?? e); /* loud downstream */ }
    }
    try { require("./webdrop.cjs").saveB64(stores.dir, rec, { sub: "webdrop", prefix: "u-" }); } catch { /* record only */ }
    uploadFiles.push(rec);
  }
  // A previous turn on this session can still be running (a stuck escalation, a long
  // consult...). A NEW message always wins: abort the old turn first — a stuck turn
  // must never make "nothing happens" the only option.
  try { aborts.get(sessionId)?.abort(); } catch { /* already gone */ }
  // A new message cancels a pending idle summary so it does not evict the local model's prompt cache.
  try { clearTimeout(summaryTimers.get(sessionId)); summaryTimers.delete(sessionId); } catch { /* none */ }
  const entries = [];
  const pickIds = [modelId, stores.settings.get().models.fallbackOrder ?? []].flat().filter(Boolean);
  for (const id of pickIds) {
    const secret = stores.keystore.secret(id);
    if (secret && !entries.some((e) => e.id === secret.id)) entries.push(secret);
  }
  if (!entries.length) throw new Error('No model configured — click "+ New" under the box to add one.');
  const session = stores.sessions.get(sessionId);
  const cloudImagesAllowed = typeof allowCloudImages === "boolean" ? allowCloudImages : session?.allowCloudImages === true;
  // A failed/stopped turn leaves an EMPTY bot message in the session. Many providers —
  // free API proxies especially — reject {"role":"assistant","content":""} with a 400,
  // so ONE poisoned empty reply silently kills EVERY later message in the session
  // ("after a problem, no messages come from my models"). Drop empty bot messages here;
  // providers.cjs drops them defensively too.
  // Real engine switch (Settings -> pipeline.engine). "v2" is the tiered Engine v2 path;
  // "legacy" drops back to the V5 agent loop. Anything else stays on v2, so a stale value in a
  // hand-edited settings.json can never silently change which engine answers.
  const useV2 = String(stores.settings.get()?.pipeline?.engine || "v2").toLowerCase() !== "legacy";
  // Local models get smaller historical tool results so prompt reads stay fast.
  const firstIsLocal = useV2 && require("./engine/adapters.cjs").isLocalEntry(entries[0]);
  const localHistoryCaps = firstIsLocal
    ? (({ LOCAL_HISTORY_RESULT_CHARS, LOCAL_HISTORY_TURN_CHARS }) => ({
        maxResultChars: LOCAL_HISTORY_RESULT_CHARS,
        maxTurnChars: LOCAL_HISTORY_TURN_CHARS,
      }))(require("./engine/history.cjs"))
    : {};
  const history = useV2
    ? require("./engine/memory.cjs").buildHistoryFromSessionWithSummary(session?.msgs ?? [], {
        summary: session?.summary ?? "",
        includeToolMessages: true,
        keepRecent: 60,
        ...localHistoryCaps,
      })
    : (session?.msgs ?? []).slice(-30)
        .filter((m) => m.r !== "tool")
        .filter((m) => m.r !== "b" || String(m.text ?? "").trim().length > 0)
        .map((m) => ({ role: m.r === "u" ? "user" : "assistant", text: m.text ?? "", toolReceipt: m.toolReceipt, toolReceipts: m.toolReceipts }));
  const ctl = new AbortController();
  aborts.set(sessionId, ctl);
  const send = (payload) => { try { event.sender.send(`chat:event:${sessionId}`, payload); } catch { /* window gone */ } };
  const perm = permMode ?? stores.settings.get().permissionMode ?? "ask";
  let checkpointId = null;
  if (perm !== "plan") {
    try {
      const cp = await stores.checkpoints.make(stores.settings.get().projects.current || app.getAppPath(), sessionId);
      checkpointId = cp?.baseSha || cp?.id || null;
    } catch { /* best effort */ }
  }
  const chatSession = { url: session?.chatUrl ?? "", updated: "" }; // PATCH 22: one ChatGPT chat per Ket session
  let summaryEntry = entries[0];
  let summaryIsLocal = firstIsLocal;
  try {
    const engine = useV2 ? require("./engine/index.cjs") : require("./agent.cjs");
    const ctx = agentContext(sessionId);
    const adaptersMod = useV2 ? require("./engine/adapters.cjs") : null;
    const adapters = useV2
      ? adaptersMod.createLiveAdapters({ entries, settings: stores.settings, ctx, stores, sessionId, signal: ctl.signal, allowCloudImages: cloudImagesAllowed })
      : {};
    // Role tiers: the Local slot (or a local entry) does summaries, review and fallback.
    const localRoleEntry = (() => { try { return ctx.roleEntry("local"); } catch { return null; } })();
    const localTarget = useV2 ? (localRoleEntry || entries.find((e) => adaptersMod.isLocalEntry(e)) || null) : null;
    if (localTarget) { summaryEntry = localTarget; summaryIsLocal = adaptersMod.isLocalEntry(localTarget); }
    // Read the real local context window (llama.cpp / PolyStrata /props or /v1/models).
    const probedContextTokens = useV2 ? await adaptersMod.probeContextTokens(entries[0]).catch(() => null) : null;
    const probedLocalContextTokens = useV2 && localTarget && localTarget !== entries[0]
      ? await adaptersMod.probeContextTokens(localTarget).catch(() => null)
      : null;
    // Plugin MCP tools (Claude Code .mcp.json layout): start on demand, pass to Engine v2.
    let extraTools = [];
    if (useV2) { try { extraTools = await ensurePluginMcpTools(); } catch { extraTools = []; } }
    const result = await engine.runTurn({
      ...adapters,
      extraTools,
      history, convSummary: session?.summary ?? "", userText: text, mode: permMode ?? stores.settings.get().permissionMode ?? "ask",
      entries, primaryId: entries[0].id, sessionId, settings: stores.settings, ctx,
      contextTokens: probedContextTokens || undefined,
      localContextTokens: probedLocalContextTokens || undefined,
      checkpointId,
      signal: ctl.signal, images, files: uploadFiles, chatSession,
      routeMode: ["auto", "web", "self"].includes(routeMode) ? routeMode : (stores.settings.get().routing?.mode ?? "auto"),
      onEvent: (e) => { if (!ctl.signal.aborted && aborts.get(sessionId) === ctl) send(e); },
    });
    if (ctl.signal.aborted || aborts.get(sessionId) !== ctl) {
      return { ok: false, aborted: true, text: "", toolResults: [], toolHistory: Array.isArray(result?.toolHistory) ? result.toolHistory : [] };
    }
    try { require("./ketlog.cjs").logEvent(stores.dir, { kind: "turn:result", text: String(result?.text ?? "").slice(0, 400), meta: { ok: result?.ok !== false, stopped: result?.stopped === true, tools: (result?.toolResults ?? []).length } }); } catch { /* logging */ }
    return { ok: true, ...result };
  } catch (err) {
    if (ctl.signal.aborted || aborts.get(sessionId) !== ctl) {
      return { ok: false, aborted: true, text: "", toolResults: [], toolHistory: [] };
    }
    throw err;
  } finally {
    if (aborts.get(sessionId) === ctl) {
      aborts.delete(sessionId);
      send({ done: true }); // the renderer ALWAYS clears its streaming state now
    }
    if (chatSession.updated) { try { stores.sessions.setChatUrl(sessionId, chatSession.updated); } catch { /* best effort */ } } // PATCH 22
    try { stores.sessions.flush(); } catch { /* crash-safe: persist pending session writes */ }
    const runSummary = () => { try { require("./engine/memory.cjs").updateChatSummaryInBackground({ sessionId, session: stores.sessions.get(sessionId), entry: summaryEntry, store: stores.sessions }).then((r) => { if (r && !r.skipped) { try { require("./ketlog.cjs").logEvent(stores.dir, { kind: r.ok ? "summary:ok" : "summary:fail", text: String(r.reason ?? ""), meta: { to: r.to } }); } catch { /* log only */ } } }).catch(() => {}); } catch { /* a summary never blocks a turn */ } };
    if (summaryIsLocal) {
      // Local summary model: wait for idle so the background summary does not evict the prompt cache between quick turns.
      const timer = setTimeout(() => { summaryTimers.delete(sessionId); runSummary(); }, 90000);
      if (timer.unref) timer.unref();
      summaryTimers.set(sessionId, timer);
    } else {
      runSummary();
    }
    // Phase 5 growth: every ~10 minutes, promote a fix that repeated across 3+ chats
    // into a project/global skill. Runs off the turn path; never blocks the reply.
    if (Date.now() - (state.lastGrowthAt || 0) > 10 * 60 * 1000) {
      state.lastGrowthAt = Date.now();
      const timer = setTimeout(() => {
        try {
          require("./engine/growth.cjs").maybePromoteSkills({
            sessions: stores.sessions.all(),
            homeDir: require("node:os").homedir(),
            projectDir: stores.settings.get().projects?.current || "",
          });
        } catch { /* growth is best-effort */ }
      }, 15000);
      if (timer.unref) timer.unref();
    }
  }
}

// ---------------------------------------------------------------- task + guardian ticks
/** Effective task end (minutes-of-day) including "+15 min" extensions. */
function effectiveEnd(t, extensions) {
  const extra = extensions?.[t.id] ?? 0;
  return (t.endMin ?? (t.startMin ?? 0) + t.durMin) + extra;
}

/**
 * Task notification lifecycle (spec Reference 03):
 *   pre     — STARTS IN, `preAlertMin` before the task (default 20 min)
 *   run     — TIME REMAINING, during the task duration (depleting bar, Done / Not yet / Failed)
 *   expired — duration over, unanswered: same card + OVERDUE badge
 *   nag     — gentle re-prompt on a cooldown, up to nagMax
 * Sample data never fires anything. Every phase is deduped via routine.fired keys.
 */
function tickTaskAlerts() {
  const { settings, routine, alerts } = stores;
  if (routine.data.sample) return; // sample week must never nag
  const cfg = settings.get().alerts;
  const snap = routine.snapshot();
  const now = new Date();
  const nowMs = now.getTime();
  const day = require("./util.cjs").dayKey(now);
  const extensions = routine.data.extensions ?? {};
  const isClass = (t) => t.category === 'class';
  for (const t of snap.agenda) {
    if (t.done || t.failed || t.startMin == null || t.endMin == null) continue;
    const startMs = require('./util.cjs').fromDayKey(day, Math.floor(t.startMin / 60), t.startMin % 60).getTime();
    const endMin = effectiveEnd(t, extensions);
    const endMs = startMs + (endMin - t.startMin) * 60000;
    const info = { title: t.title, category: t.category, taskId: t.id, durSec: Math.max(60, Math.round((endMs - startMs) / 1000)) };

    // CLASSES: pre-alert + start card only. No expiry, no nag, no auto-fail.
    if (isClass(t)) {
      const preMin = cfg.preAlertMin ?? 20;
      const preKey = day + ':' + t.id + ':pre';
      if (preMin > 0 && !routine.wasFired(preKey) && nowMs >= startMs - preMin * 60000 && nowMs < startMs) {
        routine.markFired(preKey);
        fireTaskCard({ ...info, kind: 'pre', atMs: startMs });
      }
      const runKey = day + ':' + t.id + ':run';
      if (!routine.wasFired(runKey) && nowMs >= startMs && nowMs < endMs) {
        routine.markFired(runKey);
        fireTaskCard({ ...info, kind: 'run', endMs, classMode: true });
      }
      continue;
    }

    // TASKS: full lifecycle + overdue cap -> auto-fail (1.6x XP penalty)
    const overdueCapMin = cfg.overdueCapMin ?? 15;
    const overdueCapMs = startMs + (endMin - t.startMin + overdueCapMin) * 60000;
    const preMin = cfg.preAlertMin ?? 20;
    const preKey = day + ':' + t.id + ':pre';
    if (preMin > 0 && !routine.wasFired(preKey) && nowMs >= startMs - preMin * 60000 && nowMs < startMs) {
      routine.markFired(preKey);
      fireTaskCard({ ...info, kind: 'pre', atMs: startMs });
    }
    const runKey = day + ':' + t.id + ':run';
    if (!routine.wasFired(runKey) && nowMs >= startMs && nowMs < endMs) {
      routine.markFired(runKey);
      fireTaskCard({ ...info, kind: 'run', endMs });
    }
    if (nowMs >= overdueCapMs) {
      const failKey = day + ':' + t.id + ':autofail';
      if (!routine.wasFired(failKey)) {
        routine.markFired(failKey);
        const r = routine.failTask(t.id, { reason: 'overdue > ' + overdueCapMin + ' min' });
        fireTaskCard({ ...info, kind: 'autofailed', endMs, penalty: r.penalty });
      }
    } else if (nowMs >= endMs) {
      const expKey = day + ':' + t.id + ':expired';
      if (!routine.wasFired(expKey)) {
        routine.markFired(expKey);
        fireTaskCard({ ...info, kind: 'expired', endMs });
      } else if ((cfg.nagOverdue ?? true)) {
        const st = routine.nagState(t.id);
        if (st.count < (cfg.nagMax ?? 3) && nowMs - Math.max(st.lastAt, endMs) >= (cfg.nagEveryMin ?? 15) * 60000) {
          routine.recordNag(t.id, nowMs);
          fireTaskCard({ ...info, kind: 'nag', endMs });
        }
      }
    }
  }

}

/** Task cards go through the same overlay as alerts, with the task's own buttons. */
function fireTaskCard(card) {
  // V5.14.3 Phase 1: queued with a priority tier — strict "run now" cards are critical
  // (they wait for an answer, so they bypass the per-minute cap), nags are info tier.
  const prio = card.kind === "run" ? "critical" : card.kind === "autofailed" || card.kind === "expired" ? "high" : card.kind === "nag" ? "info" : "high";
  queueCard(card, `task:${card.taskId ?? card.title}:${card.kind}`, prio);
}

/** Alerts from the AlertStore (user/model-created) plus the cards that go on screen. */
function fireAlertCard(card) {
  const prio = card.kind === "start" && card.strict !== false ? "critical" : ["nag", "missed", "welcome", "lead"].includes(card.kind) ? "info" : "high";
  queueCard(card, `alert:${card.alertId ?? card.title}:${card.kind}`, prio);
}

/** The one delivery path: toast + overlay + badge count. Called only by the queue. */
function deliverCardNow(card) {
  if (stores.settings.get().alerts.toast !== false && Notification.isSupported()) {
    try {
      const n = new Notification({ title: card.title, body: card.body, icon: require("./windows.cjs").iconPath(), silent: !stores.settings.get().alerts.sound });
      n.on("click", () => showOverlay(card));
      n.show();
    } catch { /* notification centre unavailable */ }
  }
  showOverlay(card);
  try { state.window?.webContents.send("alerts:changed", stores.alerts.pending().length); } catch { /* window gone */ }
}

/** V5.14.3 Phase 1: enqueue a card — rate limit, dedupe, priority, spacing. */
function queueCard(card, key, priority) {
  if (!stores?.notify) { deliverCardNow(card); return; } // boot safety: always deliver
  stores.notify.push({ key, priority, title: card.title, fire: () => deliverCardNow(card) });
}

let powerCard = null; // {action, expiresAt, timer, dryRun}
function schedulePower(action, { sec, source = "user", dryRun = false } = {}) {
  sec = sec ?? stores.settings.get().power.countdownSec;
  const power = require("./power.cjs");
  cancelPower({ silent: true });
  const expiresAt = Date.now() + sec * 1000;
  powerCard = { action, expiresAt, dryRun, timer: null };
  const update = () => {
    if (!powerCard) return;
    const left = Math.max(0, Math.round((powerCard.expiresAt - Date.now()) / 1000));
    state.overlay?.webContents.send("overlay:tick", { action, left, total: sec, source });
    if (left <= 0) finish();
  };
  const finish = async () => {
    if (!powerCard) return;
    const card = powerCard;
    powerCard = null;
    clearInterval(card.timer);
    hideOverlay();
    const r = await power.execute(card.action, { sec, dryRun: card.dryRun });
    if (state.window && !state.window.isDestroyed()) state.window.webContents.send("power:executed", r);
  };
  powerCard.timer = setInterval(update, 500);
  update();
  showOverlay({ kind: "power", action, sec, source, title: power.ACTIONS[action]?.label ?? action });
  return { ok: true, action, sec, cancel: () => cancelPower() };
}
function cancelPower({ silent = false } = {}) {
  if (!powerCard) return { ok: false };
  clearInterval(powerCard.timer);
  powerCard = null;
  hideOverlay();
  if (!silent) require("./power.cjs").cancel({ dryRun: process.env.POWER_DRY_RUN === "1" });
  return { ok: true };
}

// ---------------------------------------------------------------- selftest / smoke
async function runSelftest() {
  const dir = stores.dir;
  const log = [];
  const push = (line) => { log.push(line); process.stdout.write(line + "\n"); };
  try {
    const probe = path.join(dir, ".write-probe");
    fs.writeFileSync(probe, "ok", "utf8"); fs.unlinkSync(probe);
    push(`[selftest] data dir writable: ${dir}`);
    // keystore
    const id = stores.keystore.save({ name: "T", url: "http://127.0.0.1:1/v1", protocol: "openai", model: "m", apiKey: "secret" }).id;
    if (JSON.stringify(stores.keystore.list()).includes("secret")) throw new Error("plaintext key in keystore");
    if (stores.keystore.secret(id).apiKey !== "secret") throw new Error("key round-trip failed");
    stores.keystore.remove(id);
    push("[selftest] keystore round-trip + encrypted key: ok");
    // sessions
    const s = stores.sessions.create({ mode: 0, title: "t" });
    stores.sessions.save({ ...s, msgs: [{ r: "u", text: "hi" }] });
    if (!stores.sessions.list(0).some((x) => x.id === s.id)) throw new Error("sessions round-trip failed");
    stores.sessions.delete(s.id); stores.sessions.undoDelete(s.id); stores.sessions.delete(s.id);
    push("[selftest] sessions create/save/delete/undo: ok");
    // routine v2
    const snap = stores.routine.snapshot();
    if (!snap.rank || !snap.days || snap.days.length !== 7) throw new Error("routine snapshot malformed");
    if (!Array.isArray(snap.template)) throw new Error("routine template missing");
    push(`[selftest] routine snapshot: rank=${snap.rank} level=${snap.level} tasks=${snap.agenda.length} template=${snap.template.length} ok`);
    // alerts with a fake clock
    const { AlertStore } = require("./alerts.cjs");
    const fakeNow = Date.now();
    const as = new AlertStore(dir, { now: () => fakeNow + 6 * 60000 });
    const al = as.create({ title: "Exam", when: new Date(fakeNow + 5 * 60000).toISOString() });
    let evs = as.tick();
    if (!evs.length) throw new Error("alerts did not fire");
    as.done(al.id);
    push(`[selftest] alerts fire + tick: ${evs.map((e) => e.kind).join(",")} ok`);
    // settings sanitize
    stores.settings.set({ away: { idleMin: "not-a-number" }, permissionMode: "bogus" });
    if (stores.settings.get().away.idleMin !== 30) throw new Error("settings sanitize failed");
    if (stores.settings.get().permissionMode !== "auto") throw new Error("settings enum failed");
    push("[selftest] settings sanitisation: ok");
    // power dry-run
    process.env.POWER_DRY_RUN = "1";
    const pr = await require("./power.cjs").execute("sleep", {});
    if (!pr.dryRun) throw new Error("power dry-run failed");
    push(`[selftest] power dry-run: ${pr.command} ok`);
    // plugins
    const pl = require("./plugins.cjs").loadAll({ pluginsDir: path.join(dir, "plugins"), disabled: stores.settings.get().plugins.disabled });
    push(`[selftest] plugins loaded: ${pl.plugins.length}`);
    // web pool + web code gen (V5.14, offline: no window, no network)
    const { WebPool } = require("./webpool.cjs");
    const webgen = require("./webgen.cjs");
    const wp = new WebPool(path.join(dir, "webpool-probe"));
    if (wp.pick("code") !== "gemini") throw new Error("webpool rotation broken");
    wp.setEnabled("gemini", false);
    if (wp.pick("code") === "gemini") throw new Error("webpool enabled filter broken");
    if (wp.pick("image") !== "copilot") throw new Error("webpool image capability broken (gemini disabled)");
    wp.setEnabled("gemini", true);
    if (!webgen.scrubSecrets("k = sk-abcdefghijklmnop123").includes("<REDACTED>")) throw new Error("secret scrubber broken");
    if (webgen.privacyGate("", ".env.local").ok) throw new Error("privacy denylist broken");
    const webgenParsed = webgen.parseGeneratedFiles("```js\n// src/a.js\nconsole.log(1);\n```", {});
    if (webgenParsed[0]?.path !== "src/a.js" || webgenParsed[0]?.content !== "console.log(1);\n") throw new Error("fence parser broken");
    push("[selftest] webpool rotation + webgen privacy gate/parser: ok");
    // V5.14.4: self review — zip round-trip + the small-tweak guard + the prompt contract (offline)
    const selfreview = require("./selfreview.cjs");
    {
      const zp = path.join(dir, "selfreview-probe", "probe.zip");
      selfreview.writeZip(zp, [{ name: "electron/a.cjs", data: "const x = 1;\n" }, { name: "src/b.txt", data: Buffer.from("hello zip") }]);
      const back = selfreview.readZip(zp);
      if (back.length !== 2 || back[0].name !== "electron/a.cjs" || String(back[0].data) !== "const x = 1;\n" || String(back[1].data) !== "hello zip") throw new Error("selfreview zip round-trip broken");
      const tweak = selfreview.assertSmallTweak({ "electron/a.cjs": "const x = 1;\nconst y = 2;\n" }, [{ path: "electron/a.cjs", content: "const x = 1;\nconst y = 3;\n" }]);
      if (!tweak.ok || tweak.stats[0].add !== 1 || tweak.stats[0].del !== 1) throw new Error("selfreview small-tweak guard broken");
      if (selfreview.assertSmallTweak({ "x.cjs": "a" }, [{ path: "evil.sh", content: "x" }]).ok) throw new Error("selfreview unknown-path guard broken");
      if (selfreview.assertSmallTweak({ "electron/a.cjs": "const x = 1;\n" }, [{ path: "electron/a.cjs", content: "" }]).ok) throw new Error("selfreview empty-tweak guard broken");
      const prompt = selfreview.buildReviewPrompt({ sources: [{ rel: "electron/a.cjs", text: "const x = 1;", lines: 1 }], omitted: [], focus: "", fileCount: 2, zipBytes: 2048 });
      if (!/TWEAK IT A LITTLE/i.test(prompt) || !/fenced code block/i.test(prompt) || !/electron\/a\.cjs/.test(prompt)) throw new Error("selfreview prompt contract broken");
      push("[selftest] selfreview zip round-trip + tweak guard + prompt contract: ok");
    }
    // V5.14.5: real web uploads — the attachment contracts, the tutor engine, webdrop
    {
      const { attachBudgetMs, normalizeAttachments } = require("./webconsult.cjs");
      if (normalizeAttachments([{ name: "x.pdf", mime: "application/pdf", b64: "" }]).files.length !== 0) throw new Error("attachment normalizer took an empty file");
      if (normalizeAttachments([{ name: "x.pdf", mime: "application/pdf", b64: Buffer.from("pdf-bytes").toString("base64") }]).files.length !== 1) throw new Error("attachment normalizer dropped a good file");
      if (normalizeAttachments(Array.from({ length: 6 }, () => ({ name: "a", b64: "QUJD" }))).files.length > 3) throw new Error("attachment cap broken");
      if (attachBudgetMs([]) !== 0 || attachBudgetMs([{}, {}]) < 60000) throw new Error("attachment budget arithmetic broken");
      const attachPrompt = require("./webprompt.cjs").craftAttachmentPrompt({ userText: "solve this please", files: [{ name: "notes.pdf", mime: "application/pdf", text: "chapter 4: momentum" }] });
      if (!/notes\.pdf/.test(attachPrompt) || !/solve this please/.test(attachPrompt) || !/momentum/.test(attachPrompt) || !/please/i.test(attachPrompt)) throw new Error("attachment prompt contract broken");
      const aha = require("./ahaboard.cjs");
      const hwStart = aha.ahaPrompt({ mode: "homework", phase: "start", userText: "2x + 5 = 17" });
      if (!/DO NOT/i.test(hwStart) || !/hint 1/i.test(hwStart)) throw new Error("homework tutor contract broken (no no-answer guard)");
      const hwHint = aha.ahaPrompt({ mode: "homework", phase: "hint", hints: 2 });
      if (!/no answer/i.test(hwHint)) throw new Error("homework hint contract broken (it may leak the answer)");
      const parsed = aha.parsePartHeader("Some idea.\nPART 2 of 6");
      if (!parsed || parsed.part !== 2 || parsed.parts !== 6) throw new Error("part header parser broken");
      if (aha.nextAhaState({ mode: "topic", active: true, part: 1 }, { type: "reveal" }).phase === "revealed") throw new Error("topic mode must never reveal (homework only)");
      const wd = require("./webdrop.cjs");
      if (wd.sanitizeName("..\\..\\evil.exe") !== "evil.exe" || wd.sanitizeName("") !== "file") throw new Error("webdrop name sanitizer broken");
      const saved = wd.saveB64(dir, { name: "pic.png", mime: "image/png", b64: Buffer.from("pngdata").toString("base64") }, { sub: "webdrop-probe" });
      if (!saved.ok || !wd.isInside(dir, saved.file) || wd.isInside(dir, path.join(dir, "..", "escape.png"))) throw new Error("webdrop containment broken");
      push("[selftest] web uploads + aha tutor + webdrop contracts: ok");
    }
    // window
    const win = makeWindow();
    const loaded = await waitReady();
    if (loaded !== "ready") throw new Error("main window did not load");
    push("[selftest] main window loaded: ok");
    if (state.consoleErrors.length > 0) throw new Error(`console errors: ${state.consoleErrors.join(" | ")}`);
    push("[selftest] console errors: none");
    push(`[selftest] outbound non-loopback requests at boot: ${BLOCKED.count} (all blocked)`);
    push("SELFTEST OK");
    win.destroy();
    app.exit(0);
  } catch (error) {
    const file = path.join(dir, "selftest-crash.log");
    fs.writeFileSync(file, log.join("\n") + `\nSELFTEST FAILED: ${error.message}\n`, "utf8");
    process.stdout.write(`SELFTEST FAILED: ${error.message}\n(log: ${file})\n`);
    app.exit(1);
  }
}

function waitReady(timeoutMs = 30000) {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve("timeout"), timeoutMs);
    const poll = setInterval(() => { if (state.ready) { clearTimeout(timeout); clearInterval(poll); resolve("ready"); } }, 100);
  });
}

async function runSmoke() {
  let modelId = null;
  try {
    if (!stores.keystore.list().length) {
      const { LOCAL_BASE_URL, DEFAULT_LOCAL_MODEL_ID } = require("./local-model.cjs");
      const seeded = stores.keystore.save({ name: `local Qwen4 (PolyStrata)`, url: LOCAL_BASE_URL, protocol: "openai", model: DEFAULT_LOCAL_MODEL_ID, apiKey: "", local: true });
      modelId = seeded && seeded.id;
    } else {
      modelId = stores.keystore.first() && stores.keystore.first().id;
    }
  } catch (e) { process.stdout.write("SMOKE WARN: seed model failed: " + e.message + "\n"); }
  const win = makeWindow({ smoke: true });
  if (await waitReady() !== "ready") { process.stdout.write("SMOKE FAILED: window did not load\n"); app.exit(1); return; }
  ipcMain.once("smoke:result", async (_e, payload) => {
    const failures = [...(payload.failures || [])];
    if (state.consoleErrors.length) failures.push(...state.consoleErrors.map((m) => "console: " + m));
    let session = null;
    try { session = stores.sessions.create({ mode: 0, title: "smoke" }); } catch (e) { failures.push("session: " + e.message); }
    if (session) {
      try {
        const r = await runChatTurn({ sender: { send: () => {} } }, { sessionId: session.id, text: "Reply with the single word: pong", modelId });
        const reply = String(r && r.text ? r.text : "").trim();
        if (!reply) failures.push("empty reply");
        else process.stdout.write("SMOKE REPLY: " + reply.slice(0, 200) + "\n");
      } catch (e) { failures.push("chat: " + e.message); }
      try { stores.sessions.delete(session.id); } catch (e) { /* best effort */ }
    }
    const ok = failures.length === 0;
    process.stdout.write(ok ? "SMOKE OK\n" : "SMOKE FAILED: " + failures.join(" | ") + "\n");
    if (failures.length) process.stdout.write(failures.map((f) => " - " + f).join("\n") + "\n");
    app.exit(ok ? 0 : 1);
  });
  win.webContents.send("smoke:begin", {});
  setTimeout(() => { process.stdout.write("SMOKE FAILED: renderer never reported\n"); app.exit(1); }, 60000);
}


function makeWindow({ smoke = false } = {}) {
  const win = require("./windows.cjs").createMainWindow({ isSmoke: smoke });
  state.window = win;
  win.webContents.on("console-message", (_e, level, message) => { if (level >= 2) state.consoleErrors.push(String(message).slice(0, 300)); });
  ipcMain.on("renderer:error", (_e, { message, stack }) => {
    const line = stack ? String(stack).split("\n").slice(0, 4).join(" | ") : "";
    state.consoleErrors.push(`${message} ${line}`.slice(0, 600));
  });
  win.webContents.on("did-finish-load", () => { state.ready = true; });
  win.on("close", (e) => {
    if (!state.quitting && stores?.settings.get().window.closeToTray) { e.preventDefault(); win.hide(); }
  });
  win.on("focus", () => {
    const awayMs = Date.now() - state.lastSeen;
    state.lastSeen = Date.now();
    if (awayMs > 10 * 60000 && stores?.settings.get().alerts.welcomeBack) {
      const missed = stores.alerts.missedWhileAway(state.startedAt);
      if (missed.length) fireAlertCard({ kind: "welcome", title: "Welcome back", body: `${missed.length} alert${missed.length > 1 ? "s" : ""} came due while you were away:\n${missed.slice(0, 4).map((a) => `• ${a.title}`).join("\n")}`, atMs: Date.now() });
    }
  });
  return win;
}

// ---------------------------------------------------------------- boot
// A KETCODE_DATA_DIR override also isolates the Electron userData (and instance lock),
// so dev/test instances never collide with the user's running packaged app.
if (process.env.KETCODE_DATA_DIR) { try { app.setPath("userData", process.env.KETCODE_DATA_DIR); } catch { /* keep default */ } }
// selftest/smoke runs never contend with the user's real instance (different data dir, no lock)
const gotLock = (isSelftest || isSmoke) ? true : app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); }
else {
  attachNetworkGuard();
  app.whenReady().then(() => {
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true });
    stores = initStores(dir);

    // Seed bundled skills into the personal skills folder once. Never overwrites user edits.
    try {
      const skCfg = stores.settings.get().skills ?? {};
      if (skCfg.enabled !== false) {
        const os = require("node:os");
        const skMod = require("./engine/skills.cjs");
        const seeded = skMod.ensureBundledSkills({ skillsDir: skMod.resolveSkillsDir(skCfg.directory, os.homedir()) });
        if (seeded.copied.length) {
          stores.ketlog.logEvent(stores.dir, { kind: "skills:seeded", text: seeded.copied.join(", ").slice(0, 300) });
        }
      }
    } catch { /* skills are optional */ }

    // renderer override from self-improvement (if healthy)
    const active = stores.selfimprove.activeRenderer();
    state.rendererDir = active.dir;
    state.rendererCustom = active.custom;

    // timers: alerts tick (5 s), session purge (60 s) — V5.14.3: background work retries
    // QUIETLY with exponential backoff and only ever surfaces ONCE, never per-failure popups
    const bg = (name, fn, onGiveUpMsg) => stores.withQuietRetry(fn, {
      name,
      log: (e) => { try { stores.ketlog.logEvent(stores.dir, e); } catch { /* never throw */ } },
      onGiveUp: () => queueCard({ kind: "bgerror", title: `Ket hit a background problem`, body: `${name} kept failing and was stopped for now. The exact errors are in ket-events.log — nothing was lost.`, atMs: Date.now() }, `bg:${name}:${Math.floor(Date.now() / 600000)}`, "info"),
    });
    setInterval(() => { bg("alerts tick", () => {
      const evs = stores.alerts.tick();
      for (const ev of evs) fireAlertCard({ kind: ev.kind, title: ev.alert.title, body: ev.kind === "missed" ? "came due while you were away" : ev.kind === "lead" ? `in ${ev.lead} min` : ev.alert.body || "now", atMs: ev.alert.snoozeUntil ?? ev.alert.at, alertId: ev.alert.id, strict: ev.strict });
      // one quiet summary of everything the queue swallowed (max one per 5 min)
      const s = stores.notify.suppressionSummary();
      if (s.total >= 2) stores.notify.flushSuppressed((sum) => deliverCardNow({ kind: "summary", title: "Ket kept it quiet", body: `Held back ${sum.total} duplicate notification${sum.total > 1 ? "s" : ""} so you are not spammed${sum.rows?.length ? ":\n" + sum.rows.slice(-3).map((r) => `• ${r.title} (x${r.count + 1})`).join("\n") : ""}.`, atMs: Date.now() }));
    }); }, 5000).unref();
    setInterval(() => { bg("session purge", () => stores.sessions.purgeExpired()); }, 60000).unref();
    // Nightly self-review job: writes one short suggestion note; it never edits code.
    // A missed night fires once on the next tick (run_once policy).
    const { ensureNightlySelfReview, nextNightlyAt } = require("./cron.cjs");
    try { ensureNightlySelfReview(stores.cron, { hour: 3 }); } catch { /* best effort */ }
    const tickCron = () => bg("cron tick", () => {
      const fired = stores.cron.tick();
      for (const f of fired) {
        const job = f?.job;
        if (!job?.id) continue;
        try { stores.cron.reschedule(job.id, nextNightlyAt(Date.now(), 3)); } catch { /* next tick retries */ }
        if (job.payload?.kind !== "nightly_self_review") continue;
        Promise.resolve(stores.selfreview.runNightly({
          pool: stores.webPool,
          onNote: (m) => { try { stores.ketlog.logEvent(stores.dir, { kind: "selfreview:nightly-note", text: String(m).slice(0, 300) }); } catch { /* log only */ } },
        })).then((r) => {
          try { stores.ketlog.logEvent(stores.dir, { kind: r?.ok ? "selfreview:nightly-ok" : "selfreview:nightly-failed", text: String(r?.error ?? r?.id ?? "note").slice(0, 300) }); } catch { /* log only */ }
        }).catch(() => { /* next night */ });
      }
    });
    tickCron();
    setInterval(tickCron, 60000).unref();
    setInterval(() => { bg("routine tick", () => tickTaskAlerts()); }, 5000).unref();

    // V5.14.3 Phase 3: safe-state snapshot at boot (once a day) — the one-click
    // "Rollback to Safe Version" button restores exactly this kind of snapshot
    if (stores.settings.get().safestate.autoBoot !== false) {
      const last = stores.safe.list()[0];
      const today = new Date().toISOString().slice(0, 10);
      if (!last || new Date(last.at).toISOString().slice(0, 10) !== today) {
        const r = stores.safe.snapshot({ label: "boot" });
        if (r.ok) try { stores.ketlog.logEvent(stores.dir, { kind: "safestate:snapshot", text: `boot snapshot (${r.files} files)` }); } catch { /* log only */ }
      }
    }

    // guardian (idle-away sleep rule)
    const { Guardian } = require("./guardian.cjs");
    state.guardian = new Guardian({
      routine: stores.routine,
      settings: stores.settings,
      getIdleSec: () => powerMonitor.getSystemIdleTime(),
      requestSleep: (reason) => schedulePower("sleep", { sec: stores.settings.get().away.countdownSec, source: `guardian: ${reason}` }),
      onEvent: (kind, payload) => { try { state.window?.webContents.send("guardian:event", { kind, payload }); } catch { /* ignore */ } },
    });
    state.guardian.start();

    // plugins
    state.plugins = require("./plugins.cjs").loadAll({ pluginsDir: path.join(dir, "plugins"), disabled: stores.settings.get().plugins.disabled });
    state.mcp = new Map();

    // offline voice (the one-time download lands in <dataDir>/models — see voice.cjs)
    const { STTService } = require("./voice.cjs");
    state.stt = new STTService({ app, extraDirs: [path.join(dir, "models")] });

    registerIpc();

    if (isSelftest) return runSelftest();
    if (isSmoke) return runSmoke();

    makeWindow();
    require("./windows.cjs").createTray({
      onOpen: () => { if (!state.window || state.window.isDestroyed()) makeWindow(); else { state.window.show(); state.window.focus(); } },
      onQuit: () => { state.quitting = true; app.quit(); },
    });
  });

  app.on("second-instance", () => { if (state.window && !state.window.isDestroyed()) { state.window.show(); state.window.focus(); } });
  app.on("before-quit", () => { state.quitting = true; try { stores?.sessions.flush(); } catch { /* ignore */ } try { stores?.settings.flush(); } catch { /* V5.14.8: a pick made <150ms before quit used to be lost */ } });
  app.on("window-all-closed", () => { if (process.platform !== "win32") app.quit(); });
}

// ---------------------------------------------------------------- IPC
/** V5.14.3: study config changes also land in the main settings store (one source, two views). */
function syncStudyDefaults(c) {
  try {
    stores.settings.set({ study: { focusMin: c.focusMin, breakMin: c.breakMin, longBreakMin: c.longBreakMin, cyclesBeforeLongBreak: c.cyclesBeforeLongBreak, blockerEnabled: c.blockerEnabled, blockedSites: c.blockedSites ?? [] } });
  } catch { /* a settings write must never break the study dashboard */ }
}
function registerIpc() {
  const send = (ch, payload) => { try { state.window?.webContents.send(ch, payload); } catch { /* window gone */ } };

  // models
  ipcMain.handle("models:list", () => stores.keystore.list());
  ipcMain.handle("models:save", (_e, entry) => stores.keystore.save(entry));
  ipcMain.handle("models:delete", (_e, id) => { stores.keystore.remove(id); return { ok: true }; });
  ipcMain.handle("models:accountsList", (_e, id) => stores.keystore.listAccounts(id));
  ipcMain.handle("models:accountAdd", (_e, { id, name, apiKey } = {}) => stores.keystore.addAccount(id, { name, apiKey }));
  ipcMain.handle("models:accountRemove", (_e, { id, accountId } = {}) => stores.keystore.removeAccount(id, accountId));
  ipcMain.handle("models:accountSelect", (_e, { id, accountId } = {}) => stores.keystore.selectAccount(id, accountId));
  ipcMain.handle("models:fetchList", async (_e, cfg) => require("./providers.cjs").fetchModels(cfg));
  // Create/update the free:<role> entries from a source entry (URL + key cloned; keys never leave main)
  ipcMain.handle("models:setupRoles", (_e, { sourceId, defs }) => {
    const src = stores.keystore.secret(sourceId);
    if (!src) return { ok: false, error: "Pick a source entry first." };
    const roleByName = { "free:decider": "decider", "free:chat": "chat", "free:instructor": "instructor", "free:coder": "coder", "free:search": "search" };
    const roles = { ...(stores.settings.get().pipeline.roles ?? {}) };
    const touched = [];
    for (const def of defs ?? []) {
      const name = String(def.name ?? "").trim();
      if (!name || !def.model) continue;
      const existing = stores.keystore.list().find((e) => e.name === name);
      const saved = stores.keystore.save({
        id: existing?.id ?? "",
        name,
        url: src.url,
        protocol: src.protocol || "openai",
        model: String(def.model),
        apiKey: src.apiKey,
        type: "single",
      });
      touched.push(`${name} → ${saved.model}`);
      const role = roleByName[name];
      if (role) roles[role] = saved.id;
    }
    stores.settings.set({ pipeline: { roles } });
    return { ok: true, touched, roles };
  });
  ipcMain.handle("models:test", async (_e, cfg) => require("./providers.cjs").testModel(cfg));

  // sessions
  ipcMain.handle("sessions:list", (_e, mode) => stores.sessions.list(mode));
  ipcMain.handle("sessions:get", (_e, id) => stores.sessions.get(id));
  ipcMain.handle("sessions:save", (_e, session) => stores.sessions.save(session));
  ipcMain.handle("sessions:create", (_e, opts) => stores.sessions.create(opts));
  ipcMain.handle("sessions:delete", (_e, id) => stores.sessions.delete(id));
  ipcMain.handle("sessions:undoDelete", (_e, id) => stores.sessions.undoDelete(id));
  ipcMain.handle("sessions:purge", (_e, id) => stores.sessions.purge(id));
  ipcMain.handle("sessions:search", (_e, q) => stores.sessions.search(q));
  // Ket memory: shared profile (view / edit / delete) + chat archive search
  ipcMain.handle("memory:profileGet", () => require("./engine/memory.cjs").readProfile({ dataDir: stores.dir }));
  ipcMain.handle("memory:profileSave", (_e, text) => require("./engine/memory.cjs").setProfileText(text, { dataDir: stores.dir }));
  ipcMain.handle("memory:profileDelete", (_e, payload = {}) => {
    const m = require("./engine/memory.cjs");
    if (payload && payload.index !== undefined && payload.index !== null) return m.deleteProfileEntry(payload.index, { dataDir: stores.dir });
    if (payload && payload.match) return m.deleteProfileEntry(payload.match, { dataDir: stores.dir });
    return m.clearProfile({ dataDir: stores.dir });
  });
  // Long-term facts saved by the agent with memory_write (memory.json): view and forget them.
  ipcMain.handle("memory:facts", () => {
    try {
      const data = stores.memory?.data && typeof stores.memory.data === "object" ? stores.memory.data : {};
      return Object.entries(data)
        .map(([key, v]) => ({ key, value: String(v?.value ?? ""), ts: Number(v?.ts) || 0 }))
        .sort((a, b) => (b.ts || 0) - (a.ts || 0));
    } catch { return []; }
  });
  ipcMain.handle("memory:forget", (_e, key) => {
    try { stores.memory.delete(String(key ?? "")); return { ok: true }; }
    catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
  });
  ipcMain.handle("snapshot:capture", async (_e, { turnId, fileRels }) => {
    const { captureSnapshot } = require("./snapshot.cjs");
    return captureSnapshot(stores.settings.get().projects.current || app.getAppPath(), turnId, fileRels);
  });
  ipcMain.handle("snapshot:restore", async (_e, { turnId }) => {
    const { restoreSnapshot } = require("./snapshot.cjs");
    return restoreSnapshot(stores.settings.get().projects.current || app.getAppPath(), turnId);
  });
  ipcMain.handle("snapshot:list", async () => {
    const { listSnapshots } = require("./snapshot.cjs");
    return listSnapshots(stores.settings.get().projects.current || app.getAppPath());
  });
  
  // Session checkpoints (save/resume across restarts)
  ipcMain.handle("session:listCheckpoints", async (_e, { workspace }) => {
    const { listSessionCheckpoints } = require("./checkpoint.cjs");
    return listSessionCheckpoints(workspace || stores.settings.get().projects.current || app.getAppPath());
  });
  ipcMain.handle("session:saveCheckpoint", async (_e, { sessionId, workspace, messages, taskPlan, compactionCount, status }) => {
    const { saveSessionCheckpoint } = require("./checkpoint.cjs");
    return saveSessionCheckpoint(workspace || stores.settings.get().projects.current || app.getAppPath(), sessionId, { messages, taskPlan, compactionCount, status });
  });
  ipcMain.handle("session:loadCheckpoint", async (_e, { sessionId, workspace }) => {
    const { loadSessionCheckpoint } = require("./checkpoint.cjs");
    return loadSessionCheckpoint(workspace || stores.settings.get().projects.current || app.getAppPath(), sessionId);
  });
  ipcMain.handle("session:deleteCheckpoint", async (_e, { sessionId, workspace }) => {
    const { deleteSessionCheckpoint } = require("./checkpoint.cjs");
    return deleteSessionCheckpoint(workspace || stores.settings.get().projects.current || app.getAppPath(), sessionId);
  });

  // chat + agent
  ipcMain.handle("chat:send", (event, payload) => runChatTurn(event, payload));
  ipcMain.handle("chat:stop", (_e, sessionId) => { aborts.get(sessionId)?.abort(); return { ok: true }; });
  ipcMain.on("approval:response", (_e, { id, granted }) => {
    const p = approvals.get(id);
    if (p) { clearTimeout(p.timer); approvals.delete(id); p.resolve(Boolean(granted)); }
  });

  // routine
  ipcMain.handle("routine:snapshot", () => stores.routine.snapshot());
  ipcMain.handle("routine:done", (_e, id) => stores.routine.doneTask(id));
  ipcMain.handle("routine:undoDone", (_e, id) => stores.routine.undoDone(id));
  ipcMain.handle("routine:addTask", (_e, input) => stores.routine.addTask(input));
  ipcMain.handle("routine:updateTask", (_e, { id, patch }) => stores.routine.updateTask(id, patch));
  ipcMain.handle("routine:deleteTask", (_e, id) => stores.routine.deleteTask(id));
  ipcMain.handle("routine:deleteTemplate", (_e, id) => stores.routine.deleteTemplate(id));
  ipcMain.handle("routine:applyProposal", () => stores.routine.applyProposal());
  ipcMain.handle("routine:dismissProposal", () => { stores.routine.setProposal(null); return { ok: true }; });
  ipcMain.handle("routine:configGet", () => stores.routine.getConfig());
  ipcMain.handle("routine:configSet", (_e, patch) => stores.routine.setConfig(patch));
  ipcMain.handle("routine:configReset", () => stores.routine.resetConfig());
  ipcMain.handle("routine:clearSample", () => stores.routine.clearSample());
  ipcMain.handle("routine:claimJudge", async (_e, text) => {
    try {
      const claimMod = require("./routineclaims.cjs");
      const cfgData = stores.routine.getConfig();
      const pickIds = [cfgData.claimModelId, ...(stores.settings.get().models.fallbackOrder ?? [])].filter(Boolean);
      let modelCfg = null;
      for (const id of pickIds) {
        const secret = stores.keystore.secret(id);
        if (secret) { modelCfg = secret; break; }
      }
      if (!modelCfg) throw new Error("No model configured");
      const now = stores.routine.now();
      const pad = (n) => String(n).padStart(2, "0");
      const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      const yestDate = new Date(now.getTime() - 86400000);
      const yesterday = `${yestDate.getFullYear()}-${pad(yestDate.getMonth() + 1)}-${pad(yestDate.getDate())}`;
      const nowMin = now.getHours() * 60 + now.getMinutes();
      const tasks = (stores.routine.data.tasks || []).filter((t) => {
        if (t.date !== today && t.date !== yesterday) return false;
        if (t.date === today && t.startMin != null && t.startMin > nowMin) return false;
        return true;
      });
      const judged = await claimMod.judge(text, tasks, require("./providers.cjs").complete, modelCfg);
      const task = tasks.find((t) => t.id === judged.taskId);
      if (!task) throw new Error("Task not found");
      const rule = (cfgData.claimTable && cfgData.claimTable[judged.category]) || { pct: 0, penalty: true };
      const pct = Number(rule.pct) || 0;
      const xp = pct > 0 ? Math.max(1, Math.round(task.xp * pct)) : 0;
      const willRefund = Boolean(task.failed && (stores.routine.data.ledger || []).some((e) => e.taskId === task.id && typeof e.why === "string" && e.why.startsWith("FAILED:") && !e.refund));
      const { formatModelLabel } = require("./routine.cjs");
      const modelName = formatModelLabel(modelCfg);
      if (judged.category === "none") {
        return { ok: true, taskId: task.id, title: task.title, category: judged.category, pct: 0, xp: 0, willRefund: false, reason: judged.reason, modelName, applyable: false, message: "No change - penalty stays" };
      }
      return { ok: true, taskId: task.id, title: task.title, category: judged.category, pct, xp, willRefund, reason: judged.reason, modelName, applyable: true };
    } catch (err) {
      return { ok: false, error: `Claim failed: ${err?.message || err}, try again` };
    }
  });
  ipcMain.handle("routine:claimApply", (_e, { taskId, category } = {}) => {
    const res = stores.routine.claimTask(taskId, category);
    console.log(`[routine] claim taskId=${taskId} category=${category} ok=${res.ok}${res.error ? ` error=${res.error}` : ""}`);
    return res;
  });

  // alerts
  ipcMain.handle("alerts:list", () => stores.alerts.pending());
  ipcMain.handle("alerts:create", (_e, input) => stores.alerts.create(input));
  ipcMain.handle("alerts:cancel", (_e, id) => stores.alerts.cancel(id));
  ipcMain.handle("alerts:done", (_e, id) => stores.alerts.done(id));
  ipcMain.handle("alerts:snooze", (_e, { id, min }) => stores.alerts.snooze(id, min));

  // V5.16: Ket Coach + Ket Chess. Truth lives in coach.cjs/chess.cjs (JavaScript); the
  // models only write question text and solve the steps that need depth. Every model call
  // goes through providers.cjs, so local/cloud classification and sampling keys stay correct.
  const coachSend = (payload) => { try { state.window?.webContents.send("coach:event", payload); } catch { /* window gone */ } };
  const coachCall = async (entry, payload) => {
    const providers = require("./providers.cjs");
    if (!entry || !entry.url) throw new Error("no model entry configured for this role");
    const cfg = entry.id && !entry.model ? (stores.keystore.secret(entry.id) || entry) : entry;
    return providers.complete({ ...cfg, ...payload }, { signal: payload.signal, timeoutMs: payload.timeoutMs ?? 120000 });
  };
  const coachEntries = () => require("./coach-director.cjs").pickEntries({
    keystore: stores.keystore,
    settings: stores.settings,
    isLocalEntry: require("./local-model.cjs").isLocalModelEntry,
  });
  ipcMain.handle("coach:snapshot", () => stores.coach.snapshot());
  ipcMain.handle("coach:plan", () => require("./coach-director.cjs").planToday(stores.coach));
  ipcMain.handle("coach:packet", async (_e, input) => {
    const { local, cloud } = coachEntries();
    if (!local) return { ok: false, error: "Configure a local model in Settings → Models first — the coach writes questions locally." };
    const director = require("./coach-director.cjs");
    try {
      const r = await director.makePacket({
        coach: stores.coach, call: coachCall, local, cloud,
        count: Math.max(2, Math.min(8, Number(input?.count) || 4)),
        extra: String(input?.extra || "").slice(0, 400),
        onEvent: coachSend,
      });
      coachSend({ type: "done", items: r.items.length, tier: r.tier, cloudCalls: r.cloudCalls, retired: r.retired });
      return { ok: true, ...r };
    } catch (e) {
      coachSend({ type: "error", text: String(e.message || e) });
      return { ok: false, error: String(e.message || e), items: stores.coach.templatePacket(3) };
    }
  });
  ipcMain.handle("coach:answer", (_e, payload) => stores.coach.recordAnswer(payload || {}));
  ipcMain.handle("coach:dismissNote", (_e, text) => stores.coach.dismissNote(text));
  ipcMain.handle("coach:scriptGet", () => stores.coach.scriptGet());
  ipcMain.handle("coach:scriptSet", (_e, text) => stores.coach.scriptSet(text));
  ipcMain.handle("coach:chessState", () => ({ game: stores.coach.chessView(), puzzle: stores.coach.puzzleView(), profile: stores.coach.profileChess() }));
  ipcMain.handle("coach:chessNew", (_e, opts) => ({ game: stores.coach.startGame(opts || {}), puzzle: stores.coach.puzzleView(), profile: stores.coach.profileChess() }));
  ipcMain.handle("coach:chessMove", (_e, uci) => stores.coach.chessMove({ uci }));
  ipcMain.handle("coach:chessUndo", () => stores.coach.chessUndo());
  ipcMain.handle("coach:chessResign", () => stores.coach.chessResign());
  ipcMain.handle("coach:puzzleNew", () => ({ game: stores.coach.chessView(), puzzle: stores.coach.puzzleNew(), profile: stores.coach.profileChess() }));
  ipcMain.handle("coach:puzzleMove", (_e, uci) => stores.coach.puzzleMove({ uci }));
  ipcMain.handle("coach:puzzleHint", () => stores.coach.puzzleHint());
  // Narration after a puzzle: the local model explains the pattern it saw the learner use (or
  // miss). The verdict itself is already decided by the engine — this is only the words.
  ipcMain.handle("coach:narrate", async () => {
    const view = stores.coach.puzzleView();
    if (!view) return { ok: false, error: "no puzzle on the board" };
    const { local } = coachEntries();
    const r = await require("./coach-director.cjs").narrateChess({
      coach: stores.coach, call: coachCall, local, puzzle: view, ok: Boolean(view.solved), hint: Boolean(view.progress && view.progress.hinted), onEvent: coachSend,
    });
    return { ok: true, ...r, motif: view.motif };
  });
  ipcMain.handle("coach:reset", () => stores.coach.reset());
  ipcMain.handle("coach:explain", async (_e, itemId) => {
    const item = stores.coach.snapshot().items.find((x) => x.id === itemId);
    if (!item) return { ok: false, error: "unknown question" };
    const { local } = coachEntries();
    if (!local) return { ok: true, text: item.why, tier: "stored" };
    try {
      const res = await coachCall(local, {
        messages: [{ role: "user", text: `Explain why "${item.options[item.answer]}" is right for: ${item.stem}\n\nOptions: ${item.options.join(" | ")}\n\nThe learner got it wrong. Explain it a second way, in two sentences, plainer than the first time. No markdown.` }],
        system: "You explain one answer to one learner. Two sentences.", temperature: 0.7, maxTokens: 220, timeoutMs: 60000, purpose: "coach-explain",
      });
      stores.coach.recordModelCall({ tier: "local", ok: Boolean(res?.text) });
      const text = String(res?.text || "").trim();
      return text.length > 20 ? { ok: true, text, tier: "local" } : { ok: true, text: item.why, tier: "stored" };
    } catch (e) { return { ok: false, error: String(e.message || e), text: item.why }; }
  });
  ipcMain.handle("coach:solve", async (_e, itemId) => {
    const item = stores.coach.snapshot().items.find((x) => x.id === itemId);
    if (!item) return { ok: false, error: "unknown question" };
    const { cloud, local } = coachEntries();
    const entry = cloud || local;
    if (!entry) return { ok: false, error: "no model configured" };
    const director = require("./coach-director.cjs");
    const prompt = `Solve this step by step, then name the trap: ${item.stem}\nOptions: ${item.options.map((o, i) => `${i}. ${o}`).join(" | ")}`;
    try {
      const res = await coachCall(entry, { messages: [{ role: "user", text: prompt }], system: "Show the working in 3-5 short lines. End with the option index.", temperature: 0.2, maxTokens: 700, timeoutMs: 120000, purpose: "coach-solve" });
      stores.coach.recordModelCall({ tier: entry === local ? "local" : "cloud", ok: Boolean(res?.text) });
      const text = director.extractJson(res?.text)?.worked || String(res?.text || "");
      return { ok: true, text: text.slice(0, 1200), tier: entry === local ? "local" : "cloud" };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  });

  // V5.14.3 Phase 2: KeT Study dashboard (focus sessions, materials, flashcards, progress)
  ipcMain.handle("study:snapshot", () => stores.study.snapshot());
  ipcMain.handle("study:configGet", () => stores.study.getConfig());
  ipcMain.handle("study:configSet", (_e, patch) => { const c = stores.study.setConfig(patch); syncStudyDefaults(c); return c; });
  ipcMain.handle("study:startSession", (_e, input) => {
    const s = stores.study.startSession(input ?? {});
    // a focus session makes the blocker list real: one clear card at start (queued, deduped)
    const cfg = stores.study.getConfig();
    if (cfg.blockerEnabled && (cfg.blockedSites ?? []).length) {
      queueCard({ kind: "focus", title: `Focus: ${s.topic}`, body: `Study session running — stay out of:\n${cfg.blockedSites.slice(0, 6).map((x) => `• ${x}`).join("\n")}`, atMs: Date.now() }, `focus:${s.id}`, "high");
    }
    return s;
  });
  ipcMain.handle("study:endSession", (_e, input) => stores.study.endSession(input ?? {}));
  ipcMain.handle("study:addMaterial", (_e, input) => stores.study.addMaterial(input ?? {}));
  ipcMain.handle("study:updateMaterial", (_e, { id, patch }) => stores.study.updateMaterial(id, patch));
  ipcMain.handle("study:deleteMaterial", (_e, id) => stores.study.deleteMaterial(id));
  ipcMain.handle("study:addCards", (_e, { items, materialId }) => stores.study.addCards(items ?? [], materialId));
  ipcMain.handle("study:deleteCard", (_e, id) => stores.study.deleteCard(id));
  ipcMain.handle("study:gradeCard", (_e, { id, quality }) => stores.study.gradeCard(id, quality));
  ipcMain.handle("study:dueCards", () => stores.study.dueCards());
  ipcMain.handle("study:addSummary", (_e, input) => stores.study.addSummary(input ?? {}));
  ipcMain.handle("study:extractPdf", (_e, { base64, title }) => {
    try {
      const { extractText } = require("./pdftext.cjs");
      const buf = Buffer.from(String(base64 ?? ""), "base64");
      if (buf.length < 100) return { ok: false, error: "That PDF looks empty or unreadable." };
      const r = extractText(buf);
      if (!r.ok) return r;
      const m = stores.study.addMaterial({ kind: "pdf", title: title || "PDF", text: r.text });
      return { ok: true, material: m, chars: r.text.length, pages: r.pages };
    } catch (e) { return { ok: false, error: `Could not read that PDF: ${e?.message ?? e}` }; }
  });

  // V5.14.3 Phase 3: safe-state snapshots + one-click rollback
  // V5.14.10: read the autonomous ledger so the Task List card can hydrate on load and
  // after a restart. Read only: the renderer never writes this file.
  ipcMain.handle("tasks:current", () => {
    try {
      const dir = stores.settings.get().projects.current || app.getAppPath();
      const file = path.join(dir, ".ket", "current-plan.json");
      const raw = fs.readFileSync(file, "utf8");
      return { ok: true, ledger: JSON.parse(raw), file };
    } catch (e) {
      return { ok: false, error: String((e && e.code) || (e && e.message) || e) };
    }
  });
  ipcMain.handle("safestate:list", () => stores.safe.list());
  ipcMain.handle("safestate:snapshot", (_e, { label } = {}) => stores.safe.snapshot({ label: label || "manual" }));
  ipcMain.handle("safestate:rollback", (_e, { snapshotId } = {}) => {
    const r = stores.safe.rollback({ snapshotId, captureDebug: true });
    try { stores.ketlog.logEvent(stores.dir, { kind: r.ok ? "safestate:rollback" : "safestate:rollback-failed", text: r.ok ? `restored ${r.restored} files from ${r.snapshot?.id} (debug: ${r.debugDir})` : String(r.error) }); } catch { /* log only */ }
    return r;
  });
  ipcMain.handle("safestate:relaunch", () => { try { const { app: A } = require("electron"); A.relaunch(); A.exit(0); return { ok: true }; } catch (e) { return { ok: false, error: e?.message ?? String(e) }; } });

  // settings
  ipcMain.handle("settings:get", () => stores.settings.get());
  ipcMain.handle("settings:set", (_e, patch) => {
    const next = stores.settings.set(patch); // V5.14.8: writes settings.json at once
    // tell every window what the store now holds, so the composer pick cannot drift
    try { if (state.window && !state.window.isDestroyed()) state.window.webContents.send("settings:changed", next); } catch { /* window gone */ }
    return next;
  });

  // V5.14.8: the live orchestrated loop (plan -> sub-agent -> review -> advice -> apply -> verify)
  try {
    require("./orchwiring.cjs").registerOrchestratorIpc({ ipcMain, stores, app, agentContext, getWindow: () => state.window });
  } catch (e) {
    try { require("./ketlog.cjs").logEvent(stores.dir, { kind: "orchestrator:init-failed", text: String((e && e.message) || e) }); } catch { /* log only */ }
  }
  ipcMain.handle("settings:resetRoutine", () => stores.routine.resetConfig());

  // power + guardian
  ipcMain.handle("power:schedule", (_e, { action, sec }) => schedulePower(action, { sec }));
  ipcMain.handle("power:cancel", () => cancelPower());
  ipcMain.on("overlay:action", (_e, { kind, id, min, taskId }) => {
    if (kind === "powerCancel") { cancelPower(); return; }
    if (kind === "collapse") { collapseOverlay(true); return; }
    if (kind === "expand") { collapseOverlay(false); return; }
    if (kind === "openRoutine") {
      collapseOverlay(false);
      hideOverlay();
      if (state.window && !state.window.isDestroyed()) { state.window.show(); state.window.focus(); state.window.webContents.send("nav:routine", { taskId }); }
      return;
    }
    if (kind === "taskDone" && taskId) stores.routine.doneTask(taskId);
    if (kind === "taskExtend" && taskId) stores.routine.extendTask(taskId, min ?? stores.settings.get().alerts.extendMin ?? 15);
    if (kind === "taskFail" && taskId) stores.routine.failTask(taskId);
    if (kind === "snooze" && id) stores.alerts.snooze(id, min ?? 5);
    if (kind === "dismiss" || kind === "snooze" || kind === "taskDone" || kind === "taskFail" || kind === "taskExtend") hideOverlay();
    try { state.window?.webContents.send("alerts:changed", stores.alerts.pending().length); } catch { /* window gone */ }
    try { state.window?.webContents.send("routine:changed", {}); } catch { /* window gone */ }
  });
  ipcMain.on("overlay:click-through", (_e, on) => { try { state.overlay?.setIgnoreMouseEvents(Boolean(on), { forward: true }); } catch { /* ignore */ } });

  // cleaner
  ipcMain.handle("cleaner:scan", async (_e, ids) => { try { return { ok: true, report: await require("./cleaner.cjs").scan(ids ?? stores.settings.get().autoClean.categories, {}) }; } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle("cleaner:clean", async (_e, ids) => { try { return { ok: true, report: await require("./cleaner.cjs").clean(ids ?? stores.settings.get().autoClean.categories, {}) }; } catch (e) { return { ok: false, error: e.message }; } });

  // voice
  ipcMain.handle("voice:transcribe", async (_e, { wavBase64 }) => { try { return await require("./voice.cjs").transcribeProvider({ keystore: stores.keystore, settings: stores.settings, wavBase64 }); } catch (e) { return { error: e.message }; } });
  ipcMain.handle("voice:transcribeLocal", async (_e, pcm) => {
    try {
      if (!state.stt) state.stt = new (require("./voice.cjs").STTService)({ app });
      const text = await state.stt.transcribe(pcm);
      return { text };
    } catch (e) {
      // point at the one-time download instead of a dead end
      const msg = String(e.message ?? e);
      if (/not bundled/.test(msg)) return { error: "The offline voice model is not installed yet. Click the mic and Ket will offer to download it once (about 40 MB), or pick a provider STT model in Settings → Voice." };
      return { error: msg };
    }
  });
  ipcMain.handle("voice:status", () => ({ available: state.stt ? state.stt.available : false, downloading: state.voiceDownloading === true, pct: state.voicePct ?? null, modelDir: state.stt?.modelPath ?? null }));
  // one-time download of the offline whisper model (consent given in the renderer)
  ipcMain.handle("voice:ensureModel", async () => {
    if (state.voiceDownloading) return { ok: false, error: "The voice model download is already running." };
    if (state.stt?.available) return { ok: true, alreadyInstalled: true };
    state.voiceDownloading = true; state.voicePct = 0;
    try {
      // the network guard allowlists huggingface.co exactly for this consented flag
      stores.settings.set({ voice: { modelConsented: true } });
      const { downloadWhisper } = require("./voicemodel.cjs");
      const dir = path.join(stores.dir, "models");
      const r = await downloadWhisper(dir, { onProgress: (p) => { state.voicePct = p.pct; try { state.window?.webContents.send("voice:modelProgress", p); } catch { /* window gone */ } } });
      if (r.ok && state.stt) state.stt.refreshModelPath();
      if (r.ok) require("./ketlog.cjs").logEvent(stores.dir, { kind: "voice:model", text: "offline voice model installed" });
      return r;
    } catch (e) {
      return { ok: false, error: String(e.message ?? e) };
    } finally { state.voiceDownloading = false; }
  });

  // plugins + mcp
  const refreshPlugins = () => {
    state.plugins = require("./plugins.cjs").loadAll({ pluginsDir: path.join(stores.dir, "plugins"), disabled: stores.settings.get().plugins.disabled });
    return state.plugins.plugins;
  };
  ipcMain.handle("plugins:list", () => state.plugins?.plugins ?? []);
  ipcMain.handle("plugins:install", async () => {
    const picked = await dialog.showOpenDialog(state.window, { title: "Add a plugin folder or Markdown skill", properties: ["openDirectory", "openFile"], filters: [{ name: "Plugin / skill files", extensions: ["md", "json"] }] });
    if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true };
    const selected = path.resolve(picked.filePaths[0]);
    const selectedIsFile = fs.existsSync(selected) && fs.statSync(selected).isFile();
    const source = selectedIsFile ? path.dirname(selected) : selected;
    const isMarkdownSkill = selectedIsFile && path.extname(selected).toLowerCase() === ".md";
    if (selectedIsFile && !isMarkdownSkill) return { ok: false, error: "Only a Markdown skill file or a plugin folder can be added." };
    const id = path.basename(isMarkdownSkill ? selected.slice(0, -3) : source).replace(/[^a-zA-Z0-9._-]/g, "-");
    if (!id || id === "." || id === "..") return { ok: false, error: "Invalid plugin folder name" };
    const destination = path.join(stores.dir, "plugins", id);
    if (fs.existsSync(destination)) return { ok: false, error: `A plugin named ${id} is already installed. Remove it first.` };
    const parsed = require("./plugins.cjs").loadOne(source, { id });
    const looseSkill = isMarkdownSkill ? selected : ["SKILL.md", "skill.md"].map((name) => path.join(source, name)).find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
    if (!parsed.skills.length && !parsed.commands.length && !parsed.agents.length && !Object.keys(parsed.mcpServers).length && !parsed.hooks.length && !looseSkill) {
      return { ok: false, error: "No supported skills, commands, agents, hooks, or MCP servers were found. A single SKILL.md is supported and will be wrapped as a Ket skill." };
    }
    try {
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      if (isMarkdownSkill) await fs.promises.mkdir(destination, { recursive: false });
      else await fs.promises.cp(source, destination, { recursive: true, errorOnExist: true, force: false });
      // Compatibility shim: accept a standalone .md skill or a folder containing SKILL.md
      // and normalize it to the skills/<id>/SKILL.md layout expected by Ket skill loaders.
      if (looseSkill) require("./plugins.cjs").installStandaloneSkill({ pluginDir: destination, skillFile: looseSkill, name: id });
      refreshPlugins();
      return { ok: true, id, plugin: state.plugins.plugins.find((p) => p.id === id), converted: Boolean(looseSkill && !parsed.skills.length) };
    } catch (e) {
      await fs.promises.rm(destination, { recursive: true, force: true }).catch(() => {});
      return { ok: false, error: String(e?.message ?? e) };
    }
  });
  ipcMain.handle("plugins:remove", async (_e, id) => {
    const safeId = String(id ?? "");
    if (!/^[a-zA-Z0-9._-]+$/.test(safeId) || safeId === "." || safeId === "..") return { ok: false, error: "Invalid plugin id" };
    const root = path.resolve(path.join(stores.dir, "plugins"));
    const target = path.resolve(root, safeId);
    if (path.dirname(target) !== root) return { ok: false, error: "Invalid plugin path" };
    try {
      for (const [name, client] of state.mcp ?? []) {
        const owned = (state.plugins?.plugins ?? []).some((p) => p.id === safeId && Object.hasOwn(p.mcpServers, name));
        if (owned) { await client.stop().catch(() => {}); state.mcp.delete(name); }
      }
      await fs.promises.rm(target, { recursive: true, force: true });
      refreshPlugins();
      return { ok: true };
    } catch (e) { return { ok: false, error: String(e?.message ?? e) }; }
  });
  ipcMain.handle("mcp:start", async (_e, serverName) => {
    const def = Object.values(state.plugins?.plugins ?? []).flatMap((p) => Object.values(p.mcpServers)).find((s) => s.name === serverName);
    if (!def) return { ok: false, error: "No such MCP server" };
    if (state.mcp.has(serverName)) return { ok: true, started: true };
    const { McpClient } = require("./mcp.cjs");
    const client = new McpClient(def);
    try {
      await client.start();
      const tools = await client.listTools();
      state.mcp.set(serverName, client);
      return { ok: true, tools };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle("mcp:stop", async (_e, name) => { const c = state.mcp.get(name); if (c) { await c.stop(); state.mcp.delete(name); } return { ok: true }; });

  // self-improvement
  ipcMain.handle("selfimprove:status", () => stores.selfimprove.status());
  ipcMain.handle("selfimprove:start", async () => {
    stores.selfimprove.ensureSourceCopy();
    await stores.selfimprove.ensureGit();
    return stores.selfimprove.createWorkingCopy();
  });
  ipcMain.handle("selfimprove:preview", async (_e, { dir }) => {
    const built = await stores.selfimprove.buildWorking(dir);
    if (!built.ok) return { ok: false, error: built.error };
    const diff = stores.selfimprove.diffWorking(dir);
    return { ok: true, diff, dist: built.dist };
  });
  ipcMain.handle("selfimprove:apply", (_e, { dir }) => { const snap = stores.safe.snapshot({ label: "pre-apply" }); try { stores.ketlog.logEvent(stores.dir, { kind: "safestate:snapshot", text: `pre self-improve apply (${snap.files ?? 0} files)` }); } catch { /* log only */ } return stores.selfimprove.apply(dir); });
  ipcMain.handle("selfimprove:discard", (_e, { dir }) => stores.selfimprove.discard(dir));
  ipcMain.handle("selfimprove:revert", () => stores.selfimprove.revert());

  // checkpoints + mentions
  ipcMain.handle("checkpoints:make", async (_e, { projectDir, sessionId }) => stores.checkpoints.make(projectDir, sessionId));
  ipcMain.handle("checkpoints:undo", async (_e, { projectDir, sessionId }) => stores.checkpoints.undo(projectDir, sessionId));
  ipcMain.handle("checkpoints:has", (_e, sessionId) => stores.checkpoints.has(sessionId));
  ipcMain.handle("webconsult:ask", async (_e, { question, service }) => { try { return await stores.webConsult.ask(question, { serviceId: service, timeoutMs: 120000 }); } catch (e) { return { ok: false, reason: e.message }; } });
  ipcMain.handle("webconsult:login", (_e, { service }) => stores.webConsult.showForLogin(service));
  ipcMain.handle("webconsult:list", () => stores.webConsult.list());
  // V5.14.5: the media a web AI sends BACK — saved to disk and opened from the chat
  ipcMain.handle("webdrop:save", (_e, f) => {
    try {
      if (!f || !f.b64 || String(f.b64).length > 12 * 1024 * 1024) return { ok: false, error: "That file is too big to save." };
      return require("./webdrop.cjs").saveB64(stores.dir, f, { sub: "webmedia", prefix: "m-" });
    } catch (e) { return { ok: false, error: String(e?.message ?? e) }; }
  });
  ipcMain.handle("webdrop:open", (_e, { file }) => {
    try {
      const { isInside } = require("./webdrop.cjs");
      if (!file || typeof file !== "string" || !isInside(stores.dir, file)) return { ok: false, error: "That file is not Ket's to open." };
      require("electron").shell.openPath(file);
      return { ok: true, file };
    } catch (e) { return { ok: false, error: String(e?.message ?? e) }; }
  });
  // V5.14 web pool + webgen staging (the generated code never enters the model context)
  ipcMain.handle("webpool:status", () => stores.webPool.status());
  ipcMain.handle("webpool:setEnabled", (_e, { id, v }) => stores.webPool.setEnabled(id, v));
  ipcMain.handle("webpool:setCap", (_e, { id, n }) => stores.webPool.setCap(id, n));
  ipcMain.handle("webpool:signIn", (_e, { id }) => { const r = stores.webPool.signInRequested(id); stores.webConsult.showForLogin(id); return r; });
  // V5.14.4: self review — Ket sends itself to a web AI for a review + tweaks
  ipcMain.handle("selfreview:status", () => stores.selfreview.status());
  ipcMain.handle("selfreview:notes", () => stores.selfreview.notes());
  ipcMain.handle("selfreview:noteDelete", (_e, { id } = {}) => ({ ok: stores.selfreview.deleteNote(id) }));
  ipcMain.handle("selfreview:run", async (_e, { service, focus } = {}) => {
    const r = await stores.selfreview.run({
      pool: stores.webPool, serviceId: service ?? null, focus: String(focus ?? ""),
      onNote: (m) => { try { stores.ketlog.logEvent(stores.dir, { kind: "selfreview:note", text: String(m).slice(0, 300) }); } catch { /* log only */ } },
      onUserNotify: (m) => { try { queueCard({ kind: "selfreview", title: "Ket self review", body: String(m), atMs: Date.now() }, `selfreview:${String(m).slice(0, 60)}`, "high"); } catch { /* best effort */ } },
    });
    try { stores.ketlog.logEvent(stores.dir, { kind: r.ok ? "selfreview:done" : "selfreview:failed", text: String(r.error ?? r.note ?? `${(r.files ?? []).length} files`).slice(0, 300) }); } catch { /* log only */ }
    return r;
  });
  ipcMain.handle("selfreview:apply", async (_e, { id } = {}) => {
    const snap = stores.safe.snapshot({ label: "pre-selfreview" });
    try { stores.ketlog.logEvent(stores.dir, { kind: "safestate:snapshot", text: `pre self-review apply (${snap.files ?? 0} files)` }); } catch { /* log only */ }
    return stores.selfreview.applyJob(id ?? null, {
      onNote: (m) => { try { stores.ketlog.logEvent(stores.dir, { kind: "selfreview:note", text: String(m).slice(0, 300) }); } catch { /* log only */ } },
    });
  });
  ipcMain.handle("selfreview:rollback", (_e, { id } = {}) => stores.selfreview.rollback(id ?? null));
  ipcMain.handle("webgen:diff", (_e, { stagingDir, projectDir }) => { try { return require("./webgen.cjs").diffStaged(stagingDir, projectDir); } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle("webgen:apply", (_e, { stagingDir, projectDir }) => { const snap = stores.safe.snapshot({ label: "pre-webgen" }); try { stores.ketlog.logEvent(stores.dir, { kind: "safestate:snapshot", text: `pre webgen apply (${snap.files ?? 0} files)` }); } catch { /* log only */ } try { return require("./webgen.cjs").applyStaged(stagingDir, projectDir); } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle("webgen:discard", (_e, { stagingDir }) => { try { return require("./webgen.cjs").discardStaged(stagingDir, stores.dir); } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle("webgen:sent", (_e, { stagingDir, round }) => { try { return require("./webgen.cjs").sentText(stagingDir, round); } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle("webimage:get", (_e, { id }) => ({ dataUrl: require("./webgen.cjs").getImage(id) }));
  ipcMain.handle("app:listProjectFiles", async () => {
    try {
      const { walk } = require("./tools.cjs");
      const root = stores.settings.get().projects.current || app.getAppPath();
      const files = walk(root, { maxFiles: 400 }).map((f) => path.relative(root, f).replace(/\\/g, "/")).slice(0, 300);
      return { ok: true, files };
    } catch (e) { return { ok: false, files: [], error: e.message }; }
  });

  ipcMain.handle("skills:list", () => {
    try {
      const skCfg = stores.settings.get().skills ?? {};
      if (skCfg.enabled === false) return [];
      const os = require("node:os");
      const { loadSkills, resolveSkillsDir } = require("./engine/skills.cjs");
      const homeDir = os.homedir();
      const projectDir = stores.settings.get().projects.current || app.getAppPath();
      let pluginState = { plugins: [], commands: new Map() };
      try {
        pluginState = require("./plugins.cjs").loadAll({
          pluginsDir: path.join(stores.dir, "plugins"),
          disabled: stores.settings.get().plugins?.disabled ?? [],
        });
      } catch { /* plugins are optional */ }
      const extraSkills = (pluginState.plugins || []).flatMap((p) => (p.skills || []).map((sk) => ({ ...sk, source: "plugin" })));
      const rows = loadSkills({
        workspaceDir: projectDir,
        homeDir,
        skillsDir: resolveSkillsDir(skCfg.directory, homeDir),
        extraSkills,
      }).map((x) => ({
        name: x.name,
        description: x.description,
        category: x.category || "",
        source: x.source,
        tags: x.tags || [],
      }));
      const commandMap = new Map(pluginState.commands || []);
      try {
        for (const [name, cmd] of require("./plugins.cjs").loadCommands({ projectDir, homeDir })) commandMap.set(name, cmd);
      } catch { /* commands are optional */ }
      for (const c of commandMap.values()) {
        if (c && c.name && !rows.some((r) => r.name === c.name)) {
          rows.push({ name: c.name, description: c.description || "slash command", category: "command", source: c.source || "command", tags: [] });
        }
      }
      return rows;
    } catch { return []; }
  });

  // misc
  ipcMain.handle("app:info", () => ({
    version: app.getVersion(), dataDir: stores.dir, projectDir: stores.settings.get().projects.current,
    blockedRequests: BLOCKED.count, rendererCustom: Boolean(state.rendererCustom),
    plugins: (state.plugins?.plugins ?? []).length,
    sttAvailable: state.stt ? state.stt.available : false,
  }));
  ipcMain.handle("app:openDataFolder", () => { require("electron").shell.openPath(stores.dir); return { ok: true }; });
  ipcMain.handle("app:pickFolder", async () => {
    const r = await dialog.showOpenDialog(state.window, { properties: ["openDirectory"] });
    if (r.canceled || !r.filePaths[0]) return null;
    stores.settings.set({ projects: { current: r.filePaths[0] } });
    try { require("./engine/workspace.cjs").clearWorkspaceCache(); } catch { /* optional */ }
    return r.filePaths[0];
  });
  ipcMain.handle("app:setPermissionMode", (_e, mode) => { stores.settings.set({ permissionMode: mode }); return { ok: true }; });
  ipcMain.handle("window:minimize", () => { state.window?.minimize(); });
  ipcMain.handle("smoke:reportState", () => ({ blocked: BLOCKED.count }));
}
