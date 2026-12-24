// KetCode V5 — settings store. ONE schema with defaults; unknown keys are dropped and wrong
// types fall back to the default, so a corrupt settings.json can never crash the app.
const fs = require("node:fs");
const path = require("node:path");
const { readJson, writeJsonAtomic, deepMerge } = require("./util.cjs");

// Leaf spec: { kind: 'bool'|'int'|'num'|'str'|'enum'|'intArr'|'strArr'|'obj', default, min?, max?, enum? }
const S = (kind, def, extra = {}) => ({ kind, default: def, ...extra });
const DEFAULTS_SPEC = {
  version: S("int", 1),
  permissionMode: S("enum", "auto", { enum: ["plan", "ask", "auto"] }),
  // V5.14.7 Full access: when on, EVERY tool runs without approval cards (Auto+).
  fullAccess: S("bool", true),
  alwaysAllow: S("strArr", []),
  pipeline: {
    rounds: S("int", 3, { min: 1, max: 30 }),
    maxSteps: S("int", 50, { min: 1, max: 200 }),
    maxTokens: S("int", 8192, { min: 256, max: 65536 }),
    engine: S("enum", "v2", { enum: ["v2", "legacy"] }),
    strategy: S("enum", "auto", { enum: ["auto", "cloud-first", "local-first"] }),
    swarm: S("bool", false),
    // V5.14.2: a provider that emits nothing for this long counts as stalled -> retry,
    // then walk to the next model (never a silent dead end)
    stallSec: S("int", 45, { min: 20, max: 120 }),
    // V5.14.9: wall-clock limit for ONE chat turn, in ms. 0 = no limit, which is the
    // default: long autonomous runs must never be killed by a hidden timer (the old
    // code hard-coded 300000 ms and threw "5 min cap").
    turnTimeoutMs: S("int", 0, { min: 0, max: 86400000 }),
    // "" = same as Chat. Chat itself: "" = the model picked in the composer.
    // Task roles (Engine v2 tiers): chat = final reply · planner = plan/reason · coder = tools/sub-agents · local = vision/summaries/review/fallback. Extra legacy keys stay for the old engine: decider, instructor, search, image.
    roles: S("obj", { chat: "", planner: "", coder: "", local: "", verifier: "", decider: "", instructor: "", search: "", image: "" }),
    // V5.14.7 Claude-Code-style parallel sub-agents (spawn_subagents tool)
    subagents: { enabled: S("bool", true), max: S("int", 1, { min: 1, max: 6 }) },
    // Per-worker wall-clock budgets (ms) for the orchestrator's plan-and-verify lanes.
    // A local model is slower per step but never rate-limited, so it gets the longer budget.
    localBudgetMs: S("int", 120000, { min: 20000, max: 900000 }),
    cloudBudgetMs: S("int", 90000, { min: 20000, max: 900000 }),
  },
  // V5.14.18: weak-model mode. When the worker is a small/local model (or the user flips this),
  // the harness leans harder on verification, chunks work into <=3 steps, and appends a
  // "verify everything" steer. Auto-detected too, so this is only an explicit override.
  agent: {
    weakModel: S("bool", false),
    postEditCheck: S("bool", false),
    localTools: S("strArr", [
      "read_file", "edit_file", "write_file", "list_dir", "grep",
      "glob", "run_command", "task_plan", "load_skill", "web_search",
    ]),
  },
  // V5.14.8: the composer's model pick (a model entry id, or "auto"). It MUST live in the
  // schema: sanitize() drops unknown keys, so before this every save stripped the pick and
  // the app booted back into "auto" after each restart.
  models: { pick: S("str", "auto"), fallbackOrder: S("strArr", []), dailyCap: S("int", 0, { min: 0, max: 100000 }) },
  alerts: {
    leadMinutes: S("intArr", [30, 10, 5, 0]),
    extendMin: S("int", 15, { min: 5, max: 120 }),
    sound: S("bool", true),
    toast: S("bool", true),
    nagOverdue: S("bool", true),
    nagEveryMin: S("int", 15, { min: 1, max: 180 }),
    nagMax: S("int", 3, { min: 0, max: 10 }),
    strict: S("bool", true),          // task alerts wait to be answered, no auto-hide
    welcomeBack: S("bool", true),
  },
  away: {
    enabled: S("bool", true),
    idleMin: S("int", 30, { min: 1, max: 480 }),
    when: { classActive: S("bool", true), classSoon: S("bool", true), anythingToday: S("bool", true), always: S("bool", false) },
    soonMin: S("int", 15, { min: 0, max: 180 }),
    countdownSec: S("int", 60, { min: 10, max: 900 }),
  },
  autoClean: {
    enabled: S("bool", false),
    weekday: S("int", 0, { min: 0, max: 6 }),   // 0 = Sunday
    hour: S("int", 3, { min: 0, max: 23 }),
    categories: S("strArr", ["userTemp", "winTemp", "crashDumps", "recycleBin"]),
  },
  power: { countdownSec: S("int", 60, { min: 10, max: 900 }) },
  voice: {
    stt: S("enum", "local", { enum: ["local", "provider"] }),
    providerModelId: S("str", ""),
    // V5.14.2: set once the user accepts the one-time offline model download (the
    // network guard allowlists huggingface.co only with this flag — it was unknown to
    // the schema before, so consent could never actually be stored)
    modelConsented: S("bool", false),
    speakReplies: S("bool", true),
    voiceURI: S("str", ""),
    rate: S("num", 1, { min: 0.5, max: 2 }),
    handsFree: S("bool", false),
  },
  monitor: {
    enabled: S("bool", false),            // opt-in: foreground-app tracking during task slots
    screenshots: S("bool", false),        // opt-in: local screenshots during task slots
  },
  window: { closeToTray: S("bool", true) },
  // Hermes-style SKILL.md skills: enabled, custom folder (empty = ~/.ketcode/skills), keyword auto-load
  skills: {
    enabled: S("bool", true),
    directory: S("str", ""),
    autoLoad: S("bool", true),
  },
  webconsult: {
    enabled: S("bool", true),
    autoOnFailure: S("bool", true),
    service: S("str", ""),
  },
  // V5.14 web-first routing: which work classes go to the free web AIs first.
  // "web-first" = route to the web tool; "models-only" = the paid models do it.
  webfirst: {
    classes: S("obj", { code_gen: "web-first", image: "web-first", long_text: "web-first", second_opinion: "models-only" }),
  },
  // V5.14.2 route modes (the composer buttons): auto = settings-driven web-first
  // routing · web = consult a free web AI FIRST with a crafted prompt · self = his
  // own models only, never any web AI
  routing: {
    mode: S("enum", "auto", { enum: ["auto", "web", "self"] }),
  },
  // V5.14.3 Phase 1: the notification queue (rate limit, dedupe window, min gap)
  notifications: {
    maxPerMin: S("int", 6, { min: 1, max: 30 }),
    minGapMs: S("int", 1200, { min: 0, max: 10000 }),
    dedupeSec: S("int", 60, { min: 5, max: 600 }),
  },
  // V5.14.3 Phase 2: KeT Study — focus session + distraction blocker defaults
  study: {
    focusMin: S("int", 25, { min: 5, max: 180 }),
    breakMin: S("int", 5, { min: 1, max: 60 }),
    longBreakMin: S("int", 15, { min: 5, max: 90 }),
    cyclesBeforeLongBreak: S("int", 4, { min: 2, max: 8 }),
    blockerEnabled: S("bool", false),
    blockedSites: S("strArr", []),
  },
  // V5.14.3 Phase 3: safe-state snapshots (auto at boot + before risky applies)
  safestate: {
    keep: S("int", 10, { min: 3, max: 30 }),
    autoBoot: S("bool", true),
  },
  plugins: {
    disabled: S("strArr", []),
    trustProjectMcp: S("bool", false),
    skillCap: S("int", 30, { min: 1, max: 500 }),
    allow: S("obj", {}),
  },
  projects: { recent: S("strArr", []), current: S("str", "") },
};

function coerce(spec, value, keyPath) {
  if (value === undefined || value === null) return spec.default;
  switch (spec.kind) {
    case "bool": return typeof value === "boolean" ? value : spec.default;
    case "int": {
      const n = typeof value === "string" ? Number(value) : value;
      if (!Number.isFinite(n)) return spec.default;
      return Math.min(spec.max ?? Infinity, Math.max(spec.min ?? -Infinity, Math.round(n)));
    }
    case "num": {
      const n = typeof value === "string" ? Number(value) : value;
      if (!Number.isFinite(n)) return spec.default;
      return Math.min(spec.max ?? Infinity, Math.max(spec.min ?? -Infinity, n));
    }
    case "str": return typeof value === "string" ? value : String(value);
    case "enum": return spec.enum.includes(value) ? value : spec.default;
    case "intArr": return Array.isArray(value) ? value.map((x) => Math.round(Number(x))).filter((x) => Number.isFinite(x)).slice(0, 20) : spec.default;
    case "strArr": return Array.isArray(value) ? value.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 500) : spec.default;
    case "obj": {
      if (typeof value !== "object" || Array.isArray(value)) return { ...spec.default };
      return { ...spec.default, ...value };
    }
    default: return value;
  }
}

/** Walks the schema: keeps known keys with valid types, everything else gets its default. */
function sanitize(spec, value, keyPath = "") {
  if (spec && spec.kind) return coerce(spec, value, keyPath);
  if (!spec || typeof spec !== "object") return value;
  const out = {};
  for (const [k, sub] of Object.entries(spec)) out[k] = sanitize(sub, value?.[k], keyPath ? `${keyPath}.${k}` : k);
  return out;
}

function defaults() { return sanitize(DEFAULTS_SPEC, {}); }

class Settings {
  constructor(dir, { file = "settings.json" } = {}) {
    this.file = path.join(dir, file);
    this.listeners = new Set();
    this.data = sanitize(DEFAULTS_SPEC, readJson(this.file, {}));
    this.pending = null;
  }
  get() { return this.data; }
  /** Deep-merges a patch, validates it, saves (async, coalesced) and notifies listeners. */
  set(patch) {
    const prev = this.data;
    this.data = sanitize(DEFAULTS_SPEC, deepMerge(prev, patch || {}));
    // V5.14.8: write the file now. The old 150 ms coalesced save lost a pick made just
    // before quit, and a save that failed on Windows was swallowed with no retry.
    this.flushNow();
    if (prev !== this.data) for (const fn of this.listeners) { try { fn(this.data, prev); } catch { /* listener error must not break the store */ } }
    return this.data;
  }
  setKey(keyPath, value) {
    const patch = {};
    let cur = patch;
    const parts = keyPath.split(".");
    parts.slice(0, -1).forEach((p) => { cur[p] = {}; cur = cur[p]; });
    cur[parts[parts.length - 1]] = value;
    return this.set(patch);
  }
  reset() { return this.set(sanitize(DEFAULTS_SPEC, {})); }
  scheduleSave() { return this.flushNow(); }
  /** Writes settings.json at once, with 3 tries, and says what happened. */
  flushNow() {
    let lastError = null;
    for (let i = 0; i < 3; i += 1) {
      try { writeJsonAtomic(this.file, this.data); return { ok: true, error: "" }; }
      catch (e) { lastError = e; }
    }
    return { ok: false, error: String((lastError && lastError.message) || lastError || "write failed") };
  }
  flush() { return this.flushNow(); }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

module.exports = { Settings, DEFAULTS_SPEC, defaults, sanitize };
