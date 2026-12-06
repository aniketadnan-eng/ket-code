// Test-only bridge injected before the app loads (dist/check.html). Mirrors
// electron/preload.cjs V5 so UI checks run without Electron or a real provider.
// Chat calls resolve from window.__stubModels or window.__chatSend when overridden.
if (!window.__stubModels) window.__stubModels = { entries: [] };
window.ketcode = {
  models: {
    list: async () => [...window.__stubModels.entries],
    save: async (e) => { const id = e.id || "m-" + window.__stubModels.entries.length; window.__stubModels.entries.push({ ...e, id }); return { id }; },
    delete: async () => ({ ok: true }),
    fetchList: async (cfg) => (window.__fetchModels ? window.__fetchModels(cfg) : { models: ["stub-mini"] }),
    test: async (cfg) => (window.__testModel ? window.__testModel(cfg) : { ok: true, reply: "stub reply" }),
  },
  sessions: {
    list: async () => [],
    get: async () => null,
    save: async () => ({ ok: true }),
    create: async (opts) => ({ id: "s-stub", mode: 0, title: "New session", msgs: [], ...opts }),
    delete: async () => ({ ok: true }),
    undoDelete: async () => null,
    search: async () => [],
  },
  chat: {
    send: async ({ sessionId, text }) => {
      const entry = window.__stubModels.entries[0];
      if (!entry) throw new Error("No model configured \u2014 click \u201c+ New\u201d under the box to add one.");
      if (window.__chatSend) return window.__chatSend(sessionId, text, entry);
      const full = "Stub reply to: " + text;
      if (window.__tokCb) for (const w of full.split(/(?<=\s)/)) { window.__tokCb(w); await new Promise((r) => setTimeout(r, 30)); }
      return { ok: true, text: full, toolResults: [] };
    },
    stop: async () => ({ ok: true }),
    onEvent: (sessionId, cb) => { window.__tokCb = cb; return () => {}; },
  },
  approvals: {
    respond: () => {},
    onRequest: () => () => {},
  },
  routine: {
    snapshot: async () => (window.__routineSnap ? window.__routineSnap() : {
      rank: "E", level: 1, xpIntoLevel: 0, xpForNext: 125, streak: 0, xpToday: 0, xpGoalToday: 100,
      tasksDone: 0, tasksTotal: 1, totalXp: 0, agendaDone: 0,
      agenda: [{ id: 1, time: "9:30 AM", title: "ENG 111 \u2014 reading", xp: 20, done: false, important: true }],
      now: { kind: "important", taskId: 1, title: "ENG 111", meta: "9:30 AM \u00b7 60 min", pct: 0, leftSec: null },
      next: { title: "MAT125", meta: "11:10 AM \u00b7 50 min \u00b7 +30 XP", startsInMin: 100 },
      proposal: null, sample: true, mostImportantId: 1,
      week: [{ day: "SAT", isToday: true, events: [{ time: "11:10 AM", title: "MAT125" }] }],
      days: Array.from({ length: 7 }, (_, i) => ({ date: `11-2${i + 1}`, planned: 3 + (i % 3), completed: 2 + (i % 2) })),
      config: { version: 3 },
    }),
    done: async () => ({ ok: true }),
    undoDone: async () => ({ ok: true }),
    addTask: async () => ({ ok: true }),
    updateTask: async () => ({ ok: true }),
    deleteTask: async () => ({ ok: true }),
    applyProposal: async () => ({ ok: true }),
    dismissProposal: async () => ({ ok: true }),
    configGet: async () => ({ version: 3 }),
    configSet: async () => ({ version: 3 }),
    configReset: async () => ({ version: 3 }),
  },
  alerts: {
    list: async () => [],
    create: async () => ({ ok: true }),
    cancel: async () => ({ ok: true }),
    done: async () => ({ ok: true }),
    snooze: async () => ({ ok: true }),
    onChange: () => () => {},
  },
  settings: {
    get: async () => ({
      permissionMode: "ask",
      pipeline: { rounds: 3, roles: { chat: "" } },
      models: { fallbackOrder: [] },
      alerts: { leadMinutes: [30, 10, 5, 0], sound: true, toast: true, nagOverdue: true, nagEveryMin: 15, nagMax: 3, strict: true, welcomeBack: true },
      away: { enabled: true, idleMin: 30, when: { classActive: true, classSoon: true, anythingToday: true, always: false }, soonMin: 15, countdownSec: 60 },
      autoClean: { enabled: false, weekday: 0, hour: 3, categories: ["userTemp"] },
      power: { countdownSec: 60 },
      voice: { stt: "local", providerModelId: "", speakReplies: false, voiceURI: "", rate: 1, handsFree: false },
      monitor: { enabled: false, screenshots: false, workApps: [] },
      window: { closeToTray: true },
      plugins: { disabled: [] },
      projects: { recent: [], current: "" },
    }),
    set: async () => ({}),
    resetRoutine: async () => ({}),
  },
  cleaner: { scan: async () => ({ ok: true, report: [] }), clean: async () => ({ ok: true, report: [] }) },
  power: { schedule: async () => ({ ok: true }), cancel: async () => ({ ok: true }), onExecuted: () => () => {} },
  voice: { transcribe: async () => ({ text: "" }), transcribeLocal: async () => ({ text: "" }), status: async () => ({ available: true }) },
  plugins: { list: async () => [], mcpStart: async () => ({ ok: true }), mcpStop: async () => ({ ok: true }) },
  selfimprove: {
    status: async () => ({ hasSource: false, customRenderer: false, lastGood: false, work: [], health: {} }),
    start: async () => ({ dir: "" }),
    preview: async () => ({ ok: true, diff: { files: [] } }),
    apply: async () => ({ ok: true }),
    discard: async () => ({ ok: true }),
    revert: async () => ({ ok: true }),
  },
  app: {
    info: async () => ({ version: "5.0.0", dataDir: "", projectDir: "", blockedRequests: 0, rendererCustom: false, plugins: 0, sttAvailable: true }),
    openDataFolder: async () => ({ ok: true }),
    pickFolder: async () => null,
    setPermissionMode: async () => ({ ok: true }),
    minimize: () => {},
    onGuardianEvent: () => () => {},
  },
  smoke: { onBegin: (cb) => { window.__smokeBegin = cb; }, report: () => {} },
};
