// KetCode V5 — preload: the only bridge between renderer and main.
const { contextBridge, ipcRenderer } = require("electron");

// surface renderer crashes with their stack, not just the message
window.addEventListener("error", (e) => { try { ipcRenderer.send("renderer:error", { message: e.message, stack: e.error?.stack ?? "" }); } catch { /* ignore */ } });
window.addEventListener("unhandledrejection", (e) => { try { ipcRenderer.send("renderer:error", { message: String(e.reason?.message ?? e.reason), stack: e.reason?.stack ?? "" }); } catch { /* ignore */ } });

contextBridge.exposeInMainWorld("ketcode", {
  models: {
    list: () => ipcRenderer.invoke("models:list"),
    save: (entry) => ipcRenderer.invoke("models:save", entry),
    delete: (id) => ipcRenderer.invoke("models:delete", id),
    accountsList: (id) => ipcRenderer.invoke("models:accountsList", id),
    accountAdd: (payload) => ipcRenderer.invoke("models:accountAdd", payload),
    accountRemove: (payload) => ipcRenderer.invoke("models:accountRemove", payload),
    accountSelect: (payload) => ipcRenderer.invoke("models:accountSelect", payload),
    fetchList: (cfg) => ipcRenderer.invoke("models:fetchList", cfg),
    setupRoles: (payload) => ipcRenderer.invoke("models:setupRoles", payload),
    test: (cfg) => ipcRenderer.invoke("models:test", cfg),
  },
  sessions: {
    list: (mode) => ipcRenderer.invoke("sessions:list", mode),
    get: (id) => ipcRenderer.invoke("sessions:get", id),
    save: (session) => ipcRenderer.invoke("sessions:save", session),
    create: (opts) => ipcRenderer.invoke("sessions:create", opts),
    delete: (id) => ipcRenderer.invoke("sessions:delete", id),
    undoDelete: (id) => ipcRenderer.invoke("sessions:undoDelete", id),
    purge: (id) => ipcRenderer.invoke("sessions:purge", id),
    search: (q) => ipcRenderer.invoke("sessions:search", q),
  },
  memory: {
    profileGet: () => ipcRenderer.invoke("memory:profileGet"),
    profileSave: (text) => ipcRenderer.invoke("memory:profileSave", text),
    profileDelete: (payload) => ipcRenderer.invoke("memory:profileDelete", payload),
    facts: () => ipcRenderer.invoke("memory:facts"),
    forget: (key) => ipcRenderer.invoke("memory:forget", key),
  },
  // V5.14.10: the autonomous task ledger (read only) for the Task List card
  tasks: {
    current: () => ipcRenderer.invoke("tasks:current"),
  },
  chat: {
    send: (payload) => ipcRenderer.invoke("chat:send", payload),
    stop: (sessionId) => ipcRenderer.invoke("chat:stop", sessionId),
    onEvent: (sessionId, cb) => {
      const ch = `chat:event:${sessionId}`;
      const listener = (_e, payload) => cb(payload);
      ipcRenderer.on(ch, listener);
      return () => ipcRenderer.removeListener(ch, listener);
    },
  },
  approvals: {
    respond: (id, granted) => ipcRenderer.send("approval:response", { id, granted }),
    onRequest: (cb) => {
      const listener = (_e, payload) => cb(payload);
      ipcRenderer.on("approval:request", listener);
      return () => ipcRenderer.removeListener("approval:request", listener);
    },
  },
  routine: {
    snapshot: () => ipcRenderer.invoke("routine:snapshot"),
    done: (id) => ipcRenderer.invoke("routine:done", id),
    undoDone: (id) => ipcRenderer.invoke("routine:undoDone", id),
    addTask: (input) => ipcRenderer.invoke("routine:addTask", input),
    updateTask: (id, patch) => ipcRenderer.invoke("routine:updateTask", { id, patch }),
    deleteTask: (id) => ipcRenderer.invoke("routine:deleteTask", id),
    deleteTemplate: (id) => ipcRenderer.invoke("routine:deleteTemplate", id),
    applyProposal: () => ipcRenderer.invoke("routine:applyProposal"),
    dismissProposal: () => ipcRenderer.invoke("routine:dismissProposal"),
    configGet: () => ipcRenderer.invoke("routine:configGet"),
    configSet: (patch) => ipcRenderer.invoke("routine:configSet", patch),
    configReset: () => ipcRenderer.invoke("routine:configReset"),
    clearSample: () => ipcRenderer.invoke("routine:clearSample"),
    claimJudge: (text) => ipcRenderer.invoke("routine:claimJudge", text),
    claimApply: (payload) => ipcRenderer.invoke("routine:claimApply", payload),
  },
  alerts: {
    list: () => ipcRenderer.invoke("alerts:list"),
    create: (input) => ipcRenderer.invoke("alerts:create", input),
    cancel: (id) => ipcRenderer.invoke("alerts:cancel", id),
    done: (id) => ipcRenderer.invoke("alerts:done", id),
    snooze: (id, min) => ipcRenderer.invoke("alerts:snooze", { id, min }),
    onChange: (cb) => {
      const listener = (_e, n) => cb(n);
      ipcRenderer.on("alerts:changed", listener);
      return () => ipcRenderer.removeListener("alerts:changed", listener);
    },
  },
  settings: {
    get: () => ipcRenderer.invoke("settings:get"),
    set: (patch) => ipcRenderer.invoke("settings:set", patch),
    resetRoutine: () => ipcRenderer.invoke("settings:resetRoutine"),
    // V5.14.8: the saved settings, pushed by main after every write
    onChange: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on("settings:changed", listener);
      return () => ipcRenderer.removeListener("settings:changed", listener);
    },
  },
  // V5.14.8: the orchestrated coding loop (live plan + stage strip + Stop)
  orchestrator: {
    run: (payload) => ipcRenderer.invoke("orchestrator:run", payload),
    stop: (runId) => ipcRenderer.invoke("orchestrator:stop", runId),
    onEvent: (cb) => {
      const listener = (_e, payload) => cb(payload);
      ipcRenderer.on("orchestrator:event", listener);
      return () => ipcRenderer.removeListener("orchestrator:event", listener);
    },
  },
  // V5.14.3 Phase 2: KeT Study dashboard (focus sessions, materials, flashcards, progress)
  // V5.16: the coach (questions/Elo/personality) and the chess board. Rules and ratings are
  // computed in main; the renderer only draws and asks.
  coach: {
    snapshot: () => ipcRenderer.invoke("coach:snapshot"),
    plan: () => ipcRenderer.invoke("coach:plan"),
    packet: (input) => ipcRenderer.invoke("coach:packet", input),
    answer: (payload) => ipcRenderer.invoke("coach:answer", payload),
    explain: (itemId) => ipcRenderer.invoke("coach:explain", itemId),
    solve: (itemId) => ipcRenderer.invoke("coach:solve", itemId),
    scriptGet: () => ipcRenderer.invoke("coach:scriptGet"),
    scriptSet: (text) => ipcRenderer.invoke("coach:scriptSet", text),
    dismissNote: (text) => ipcRenderer.invoke("coach:dismissNote", text),
    chessState: () => ipcRenderer.invoke("coach:chessState"),
    chessNew: (opts) => ipcRenderer.invoke("coach:chessNew", opts),
    chessMove: (uci) => ipcRenderer.invoke("coach:chessMove", uci),
    chessUndo: () => ipcRenderer.invoke("coach:chessUndo"),
    chessResign: () => ipcRenderer.invoke("coach:chessResign"),
    puzzleNew: () => ipcRenderer.invoke("coach:puzzleNew"),
    puzzleMove: (uci) => ipcRenderer.invoke("coach:puzzleMove", uci),
    puzzleHint: () => ipcRenderer.invoke("coach:puzzleHint"),
    narrate: () => ipcRenderer.invoke("coach:narrate"),
    reset: () => ipcRenderer.invoke("coach:reset"),
    onEvent: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on("coach:event", h); return () => ipcRenderer.removeListener("coach:event", h); },
  },
  study: {
    snapshot: () => ipcRenderer.invoke("study:snapshot"),
    configGet: () => ipcRenderer.invoke("study:configGet"),
    configSet: (patch) => ipcRenderer.invoke("study:configSet", patch),
    startSession: (input) => ipcRenderer.invoke("study:startSession", input),
    endSession: (input) => ipcRenderer.invoke("study:endSession", input),
    addMaterial: (input) => ipcRenderer.invoke("study:addMaterial", input),
    updateMaterial: (id, patch) => ipcRenderer.invoke("study:updateMaterial", { id, patch }),
    deleteMaterial: (id) => ipcRenderer.invoke("study:deleteMaterial", id),
    addCards: (items, materialId) => ipcRenderer.invoke("study:addCards", { items, materialId }),
    deleteCard: (id) => ipcRenderer.invoke("study:deleteCard", id),
    gradeCard: (id, quality) => ipcRenderer.invoke("study:gradeCard", { id, quality }),
    dueCards: () => ipcRenderer.invoke("study:dueCards"),
    addSummary: (input) => ipcRenderer.invoke("study:addSummary", input),
    extractPdf: (base64, title) => ipcRenderer.invoke("study:extractPdf", { base64, title }),
  },
  // V5.14.3 Phase 3: safe-state snapshots + one-click rollback
  safestate: {
    list: () => ipcRenderer.invoke("safestate:list"),
    snapshot: (label) => ipcRenderer.invoke("safestate:snapshot", { label }),
    rollback: (snapshotId) => ipcRenderer.invoke("safestate:rollback", { snapshotId }),
    relaunch: () => ipcRenderer.invoke("safestate:relaunch"),
  },
  cleaner: {
    scan: (ids) => ipcRenderer.invoke("cleaner:scan", ids),
    clean: (ids) => ipcRenderer.invoke("cleaner:clean", ids),
  },
  power: {
    schedule: (action, sec) => ipcRenderer.invoke("power:schedule", { action, sec }),
    cancel: () => ipcRenderer.invoke("power:cancel"),
    onExecuted: (cb) => {
      const listener = (_e, r) => cb(r);
      ipcRenderer.on("power:executed", listener);
      return () => ipcRenderer.removeListener("power:executed", listener);
    },
  },
  voice: {
    transcribe: (wavBase64) => ipcRenderer.invoke("voice:transcribe", { wavBase64 }),
    transcribeLocal: (pcm) => ipcRenderer.invoke("voice:transcribeLocal", pcm),
    status: () => ipcRenderer.invoke("voice:status"),
    ensureModel: () => ipcRenderer.invoke("voice:ensureModel"),
    onModelProgress: (cb) => {
      const listener = (_e, p) => cb(p);
      ipcRenderer.on("voice:modelProgress", listener);
      return () => ipcRenderer.removeListener("voice:modelProgress", listener);
    },
  },
  webconsult: {
    ask: (question, service) => ipcRenderer.invoke("webconsult:ask", { question, service }),
    login: (service) => ipcRenderer.invoke("webconsult:login", { service }),
    list: () => ipcRenderer.invoke("webconsult:list"),
  },
  // V5.14.5: the media a web AI sends back to the chat (saved under Ket's data dir)
  webdrop: {
    save: (f) => ipcRenderer.invoke("webdrop:save", f),
    open: (file) => ipcRenderer.invoke("webdrop:open", { file }),
  },
  webpool: {
    status: () => ipcRenderer.invoke("webpool:status"),
    setEnabled: (id, v) => ipcRenderer.invoke("webpool:setEnabled", { id, v }),
    setCap: (id, n) => ipcRenderer.invoke("webpool:setCap", { id, n }),
    signIn: (id) => ipcRenderer.invoke("webpool:signIn", { id }),
  },
  selfreview: {
    status: () => ipcRenderer.invoke("selfreview:status"),
    run: (service, focus) => ipcRenderer.invoke("selfreview:run", { service, focus }),
    apply: (id) => ipcRenderer.invoke("selfreview:apply", { id }),
    rollback: (id) => ipcRenderer.invoke("selfreview:rollback", { id }),
    notes: () => ipcRenderer.invoke("selfreview:notes"),
    deleteNote: (id) => ipcRenderer.invoke("selfreview:noteDelete", { id }),
  },
  webgen: {
    diff: (stagingDir, projectDir) => ipcRenderer.invoke("webgen:diff", { stagingDir, projectDir }),
    apply: (stagingDir, projectDir) => ipcRenderer.invoke("webgen:apply", { stagingDir, projectDir }),
    discard: (stagingDir) => ipcRenderer.invoke("webgen:discard", { stagingDir }),
    sent: (stagingDir, round) => ipcRenderer.invoke("webgen:sent", { stagingDir, round }),
  },
  webimage: {
    get: (id) => ipcRenderer.invoke("webimage:get", { id }),
  },
  skills: {
    list: () => ipcRenderer.invoke("skills:list"),
  },
  plugins: {
    list: () => ipcRenderer.invoke("plugins:list"),
    install: () => ipcRenderer.invoke("plugins:install"),
    remove: (id) => ipcRenderer.invoke("plugins:remove", id),
    mcpStart: (name) => ipcRenderer.invoke("mcp:start", name),
    mcpStop: (name) => ipcRenderer.invoke("mcp:stop", name),
  },
  selfimprove: {
    status: () => ipcRenderer.invoke("selfimprove:status"),
    start: () => ipcRenderer.invoke("selfimprove:start"),
    preview: (dir) => ipcRenderer.invoke("selfimprove:preview", { dir }),
    apply: (dir) => ipcRenderer.invoke("selfimprove:apply", { dir }),
    discard: (dir) => ipcRenderer.invoke("selfimprove:discard", { dir }),
    revert: () => ipcRenderer.invoke("selfimprove:revert"),
  },
  checkpoints: {
    make: (projectDir, sessionId) => ipcRenderer.invoke("checkpoints:make", { projectDir, sessionId }),
    undo: (projectDir, sessionId) => ipcRenderer.invoke("checkpoints:undo", { projectDir, sessionId }),
    has: (sessionId) => ipcRenderer.invoke("checkpoints:has", sessionId),
  },
  app: {
    info: () => ipcRenderer.invoke("app:info"),
    listProjectFiles: () => ipcRenderer.invoke("app:listProjectFiles"),
    openDataFolder: () => ipcRenderer.invoke("app:openDataFolder"),
    pickFolder: () => ipcRenderer.invoke("app:pickFolder"),
    setPermissionMode: (mode) => ipcRenderer.invoke("app:setPermissionMode", mode),
    minimize: () => ipcRenderer.invoke("window:minimize"),
    onNavigate: (cb) => {
      const listener = (_e, payload) => cb(payload);
      ipcRenderer.on("nav:routine", listener);
      return () => ipcRenderer.removeListener("nav:routine", listener);
    },
    onRoutineChanged: (cb) => {
      const listener = (_e, payload) => cb(payload);
      ipcRenderer.on("routine:changed", listener);
      return () => ipcRenderer.removeListener("routine:changed", listener);
    },
    onGuardianEvent: (cb) => {
      const listener = (_e, payload) => cb(payload);
      ipcRenderer.on("guardian:event", listener);
      return () => ipcRenderer.removeListener("guardian:event", listener);
    },
  },
  smoke: {
    onBegin: (cb) => ipcRenderer.once("smoke:begin", (_e, payload) => cb(payload)),
    report: (payload) => ipcRenderer.send("smoke:result", payload),
  },
});
