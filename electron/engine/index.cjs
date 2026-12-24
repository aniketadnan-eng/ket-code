"use strict";

const os = require("node:os");
const path = require("node:path");
const { createToolGateway, LOCAL_READ_CHAR_BUDGET, LOCAL_PERSIST_RESULT_THRESHOLD } = require("./tool-gateway.cjs");
const { runCoreLoop, MAX_STEPS, DEFAULT_MAX_TOKENS } = require("./core-loop.cjs");
const { contextTokensFor, promptBudgetTokens } = require("./context.cjs");
const { classifyIntent, routeRole, reviewCloudAnswer } = require("./router.cjs");
const { reviewEdits } = require("./critic.cjs");
const { consultFrontier } = require("./frontier.cjs");
const { runSubagents } = require("./subagent.cjs");
const { runTwoModelTurn, verifyWithCloud } = require("./orchestrator.cjs");
const { tierForEntry, isLocalEntry, supportsVision } = require("./adapters.cjs");
const {
  normalizeStrategy,
  resolveLocalToolNames,
  LOCAL_SKILLS_CATALOG_CHARS,
  LOCAL_SKILLS_MAX_COUNT,
  pickWorker,
} = require("./strategy.cjs");
const { defaultCloudHealth } = require("./cloud-reliability.cjs");
const {
  roleEntryOf,
  runLocalSerial,
  runPlanner,
  firstReplyTimeout,
  isPlanRequest,
  loadRepoMap,
} = require("./tiers.cjs");
const { appendEvent } = require("../eventlog.cjs");
const { createEventLog } = require("./event-log.cjs");
const { decideHandoff, applyWorker, buildTurnLog } = require("./handoff.cjs");
const {
  loadSkills,
  resolveSkillsDir,
  withKetToolMap,
  buildSkillCatalog,
  buildSkillLoadResult,
  matchSkills,
  parseSlashSkill,
  saveSkill,
  skillUsageStats,
  recordSkillUse,
  MAX_TURN_SKILLS,
} = require("./skills.cjs");
const {
  buildEscalationBrief,
  validateAdvice,
  detectStall,
  ADVISOR_TAG,
  MAX_ESCALATIONS,
} = require("./escalation.cjs");

const fs = require("node:fs");

// Discovery (plugins, agents, commands, skills) is read from disk on every turn.
// Cache it briefly per workspace+home+config, invalidated by directory mtimes.
const _discoveryCache = new Map();
const DISCOVERY_TTL_MS = 10000;
function dirStamp(dirs) {
  return dirs.filter(Boolean).map((d) => {
    try { const st = fs.statSync(d); return `${st.mtimeMs}`; } catch { return "0"; }
  }).join("|");
}
function cachedDiscovery(key, dirs, compute) {
  const full = `${key}::${dirStamp(dirs)}`;
  const now = Date.now();
  const hit = _discoveryCache.get(full);
  if (hit && now - hit.at < DISCOVERY_TTL_MS) return hit.value;
  const value = compute();
  if (_discoveryCache.size >= 64) _discoveryCache.clear();
  _discoveryCache.set(full, { at: now, value });
  return value;
}

function summarizeToolArgs(args) {
  if (args == null) return "";
  if (typeof args !== "object") return String(args).replace(/\s+/g, " ").slice(0, 180);
  const parts = [];
  let total = 0;
  for (const [k, v] of Object.entries(args)) {
    let s = typeof v === "string" ? v : JSON.stringify(v);
    s = String(s ?? "").replace(/\s+/g, " ").slice(0, 70);
    const part = `${k}=${s}`;
    if (total + part.length > 200) {
      parts.push(`${k}=…`);
      break;
    }
    parts.push(part);
    total += part.length + 1;
  }
  return parts.join(" ").slice(0, 240);
}

/**
 * KetCode Engine v2 — 3-Tier Closed-Loop Orchestrator
 *
 * Tier 0 (router.cjs): Local Qwen intent gate (chat / clarify / task)
 * Tier 1 (core-loop.cjs): Free Cloud streaming tool loop (10-step cap)
 * Tier 0 (critic.cjs): Diff + syntax critic
 * Tier 2 (frontier.cjs): Max 2 surgical rescue passes on real stall signals
 */
async function runTurn(opts = {}) {
  const userText = String(opts.userText ?? opts.prompt ?? opts.message ?? opts.userMessage ?? "");
  const {
    history: rawHistory = [],
    convSummary = "",
    mode = "ask",
    entries = [],
    settings,
    ctx = {},
    onEvent,
    signal,
    callModel,
    callLocal = null,
    askWeb = null,
    images = [],
    maxTokens,
    contextTokens,
    extraTools = [],
  } = opts;

  const rawEmit = typeof onEvent === "function" ? onEvent : () => {};
  const dataDir = opts.dataDir || ctx?.dataDir || null;
  const newLogPath = opts.eventLogPath || ctx?.eventLogPath || null;
  let baseEventLog = opts.eventLog || null;
  if (!baseEventLog && newLogPath) {
    baseEventLog = createEventLog({
      path: newLogPath,
      secrets: (Array.isArray(entries) ? entries : []).map((e) => e && e.apiKey).filter(Boolean),
    });
  }
  const useNewEventLog = Boolean(baseEventLog);
  const sessionId = opts.sessionId ?? ctx?.sessionId ?? "default";
  const turnId = opts.turnId || `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const eventLog = baseEventLog
    ? typeof baseEventLog.child === "function"
      ? baseEventLog.child({ sessionId, turnId })
      : baseEventLog
    : null;
  const newLog = (event, fields) => {
    if (!eventLog || typeof eventLog.log !== "function") return;
    try {
      eventLog.log(event, fields);
    } catch {
      /* logging must never break a turn */
    }
  };
  const logEvent = (event) => {
    if (!dataDir || useNewEventLog) return;
    try {
      appendEvent(dataDir, event);
    } catch {
      /* logging must never break a turn */
    }
  };
  const emit = (e) => {
    if (e && typeof e === "object") {
      try {
        if (e.tier) {
          const tier = typeof e.tier === "string" ? e.tier : e.tier.id || e.tier.label || "unknown";
          const configuredModel = e.model ?? (typeof e.tier === "object" ? e.tier.model : undefined) ?? null;
          const event = { kind: "tier", tier, model: configuredModel };
          if (e.responseModel) event.responseModel = e.responseModel;
          if (e.fallbackFrom) event.fallbackFrom = e.fallbackFrom;
          logEvent(event);
          // Mirror tier transitions (including fallbacks) into the new event log.
          try {
            newLog("tier", {
              tier,
              model: configuredModel,
              ...(e.responseModel ? { responseModel: e.responseModel } : {}),
              ...(e.fallbackFrom ? { fallbackFrom: e.fallbackFrom } : {}),
            });
          } catch {
            /* never break a turn */
          }
        }
        if (e.tool && e.tool.state === "done") {
          const r = e.tool.result || {};
          const event = {
            kind: "tool",
            tool: String(e.tool.name || "tool"),
            args: summarizeToolArgs(e.tool.args),
            ok: r.ok !== false,
          };
          if (r.ok === false) event.error = String(r.error || r.stderr || "failed").slice(0, 300);
          logEvent(event);
          newLog("tool_call", {
            tool: String(e.tool.name || "tool"),
            ok: r.ok !== false,
            duration_ms: Number(e.tool.durationMs ?? 0),
          });
        }
        if (e.stage === "Paused" || e.stage === "Step limit") {
          logEvent({
            kind: "maxSteps",
            note: String(e.note || "Reached step limit"),
            steps: e.steps ?? null,
            maxSteps: e.maxSteps ?? MAX_STEPS,
          });
        }
        if (e.error) {
          const msg = typeof e.error === "string" ? e.error : e.error?.message || String(e.error);
          logEvent({ kind: "error", message: String(msg).slice(0, 500) });
          newLog("error", { message: String(msg) });
        }
      } catch {
        /* logging must never break a turn */
      }
    }
    rawEmit(e);
  };
  const modelLabel = entries?.[0]?.model || "default";
  // User profile (memory-profile.md) + saved long-term facts (memory_write -> memory.json).
  // Both must reach the system prompt, or a fact saved in one chat is never recalled in the next.
  const profileBlock = (() => {
    const memoryMod = require("./memory.cjs");
    let block = memoryMod.loadProfileBlock(dataDir);
    try {
      const mem = ctx && typeof ctx === "object" ? ctx.memory : null;
      const memProjectDir =
        (typeof settings?.get === "function" ? settings.get()?.projects?.current : settings?.projects?.current) ||
        opts.projectDir || ctx?.projectDir || "";
      let facts = "";
      if (mem && typeof mem.recall === "function") {
        facts = String(mem.recall({ query: userText, projectDir: memProjectDir }) || "").trim();
      }
      if (!facts) {
        // Rank facts stored on disk even when the host memory object only exposes read().
        facts = memoryMod.recallMemoryBlock({ dataDir, projectDir: memProjectDir, query: userText });
      }
      if (!facts) {
        const raw = mem && typeof mem.read === "function" ? String(mem.read() || "").trim() : "";
        if (raw) facts = memoryMod.rankMemoryText(raw, userText, { maxChars: 1800 });
      }
      if (facts) {
        block += `\n\n--- Long-term memory (relevance-ranked for this request; may be stale - verify before trusting; use memory_read or memory_forget for more) ---\n${facts}`;
      }
    } catch { /* memory is optional */ }
    return block;
  })();
  const turnStartedAt = Date.now();
  let handoff = null;
  let turnModel = modelLabel;
  newLog("turn_start", { mode, model: modelLabel });
  const loadedSkillNames = [];
  const finishTurn = (result) => {
    try {
      if (loadedSkillNames.length && result?.ok !== false && !result?.aborted) {
        const statsHome = opts.homeDir || ctx?.homeDir || os.homedir();
        for (const nm of loadedSkillNames) recordSkillUse(nm, { homeDir: statsHome, use: false, success: true });
      }
    } catch { /* skill stats are best-effort */ }
    try {
      const turnLog = buildTurnLog({
        model: turnModel,
        tools: result?.toolResults || [],
        durationMs: Date.now() - turnStartedAt,
        handoff,
      });
      if (result && typeof result === "object") result.turnLog = turnLog;
      newLog("turn_log", turnLog);
      logEvent({ kind: "turnLog", ...turnLog });
    } catch { /* logging must never break a turn */ }
    try {
      const fields = {
        ok: result?.ok !== false,
        aborted: Boolean(result?.aborted),
        stopped: Boolean(result?.stopped),
        steps: result?.steps ?? 0,
        tool_count: Array.isArray(result?.toolResults) ? result.toolResults.length : 0,
        duration_ms: Date.now() - turnStartedAt,
      };
      if (result?.intent) fields.intent = result.intent;
      if (result?.truncated) fields.truncated = true;
      if (result?.error) fields.error = String(result.error);
      newLog("turn_end", fields);
    } catch {
      /* logging must never break a turn */
    }
    return result;
  };

  if (signal?.aborted) {
    return finishTurn({ ok: false, aborted: true, text: "", toolResults: [], toolHistory: [] });
  }

  const s = typeof settings?.get === "function" ? settings.get() : settings || {};
  // Explicit "use coder" / "/coder" / "don't use qwen" turns the local model off for this WHOLE
  // turn: no worker fallback, no local helper (intent gate, diff critic, verifier), no local
  // summarizer. Parsed here, before any helper closure is built, so nothing can leak a local call.
  const { parseModelOverride } = require("./router.cjs");
  const override = parseModelOverride(userText);
  const allowLocal = !override.noLocalFallback;
  const rawStrategy = opts.strategy ?? s?.pipeline?.strategy;
  const strategy = rawStrategy ? normalizeStrategy(rawStrategy, "local-first") : "local-first";
  const cloudHealth = opts.cloudHealth || defaultCloudHealth;
  const localTools = resolveLocalToolNames(s);
  const subagentCap = Math.max(1, Math.min(4, Math.floor(Number(s?.pipeline?.subagents?.max)) || 4));
  const maxSteps = Math.max(1, Math.min(100, Number(s?.pipeline?.maxSteps) || MAX_STEPS));
  const projectDir = s?.projects?.current || ctx?.projectDir || process.cwd();
  const fullAccess = Boolean(s?.fullAccess);
  const alwaysAllowed = s?.alwaysAllowed || [];

  // Role tiers (Engine v2 + live adapters): Chat, Planner, Coder/Subagent, Local core.
  // Without opts.makeCaller (unit tests / simple callers) every tier falls back to the
  // composer's callModel and callLocal, so the old path is unchanged.
  const useTiers = typeof opts.makeCaller === "function";
  const makeRoleCaller = (entry) => (useTiers && entry ? opts.makeCaller([entry]) : null);
  const chatEntry = roleEntryOf(ctx, "chat");
  const plannerEntry = roleEntryOf(ctx, "planner");
  const coderEntry = roleEntryOf(ctx, "coder");
  const localEntry =
    roleEntryOf(ctx, "local") ||
    (Array.isArray(entries) ? entries.find((e) => e && isLocalEntry(e)) : null) ||
    null;
  const chatCall = makeRoleCaller(chatEntry) || callModel;
  const coderCall = makeRoleCaller(coderEntry) || chatCall;
  const plannerCall = makeRoleCaller(plannerEntry) || null;
  const localCoreCall = makeRoleCaller(localEntry) || null;
  // Third-model role: an INDEPENDENT cloud verifier (different free model than the planner).
  // It reviews executed work so a weak/local coder's bugs get caught by a model that didn't write them.
  const verifierEntry = roleEntryOf(ctx, "verifier");
  const verifierCall = makeRoleCaller(verifierEntry) || null;
  const serialLocalCall = localCoreCall
    ? (args = {}) => runLocalSerial(() => localCoreCall(args))
    : null;
  const callForTier = useTiers
    ? (tier) => {
        if (tier === "local") return allowLocal ? serialLocalCall : null;
        if (tier === "planner") return plannerCall || coderCall || (allowLocal ? chatCall : null);
        return coderCall || chatCall;
      }
    : null;
  // Local helpers (intent, diff critic, verifier nudge) use the Local slot when it is set —
  // and NEVER when the user said "use coder": this is the single gate for every helper call, so
  // a post-edit review can't silently wake the local model the user just switched off.
  const localHelperImpl =
    useTiers && localCoreCall
      ? async (args = {}) => {
          try {
            const r = await runLocalSerial(() =>
              localCoreCall({
                messages: [{ role: "user", text: String(args?.prompt || "") }],
                maxTokens: 320,
                signal: args?.signal || signal,
                onEvent: () => {},
              })
            );
            const text = String(r?.text || "").trim();
            return r && !r.error && text ? { text } : null;
          } catch {
            return null;
          }
        }
      : callLocal;
  const localHelper = allowLocal ? localHelperImpl : null;

  const mainEntry = (useTiers ? coderEntry || chatEntry : null) || entries?.[0] || null;
  // Weak-model mode: lean harder on verification when the worker is a small/local model, the
  // user flipped the setting, or the model name looks like a compact one. Surfaced to the loop
  // as `weakModel` so it can append a "verify everything / chunk the work" steer.
  const coderModelName = String(coderEntry?.model || chatEntry?.model || mainEntry?.model || "").toLowerCase();
  const weakModel = Boolean(s?.agent?.weakModel)
    || isLocalEntry(coderEntry)
    || Boolean(localCoreCall)
    || /\b(qwen|llama|gemma|phi|mistral|local|deepseek-lite|qwq|tiny|mini|small|1b|3b|7b)\b/.test(coderModelName);
  const effectiveContextTokens = contextTokens ?? contextTokensFor(mainEntry);
  // Local models get a lean prompt budget (old tool results compacted) so calls stay fast.
  const promptContextTokens = promptBudgetTokens(mainEntry, effectiveContextTokens);
  const homeDir = opts.homeDir ?? ctx?.homeDir ?? os.homedir();
  const skillsCfg = s?.skills && typeof s.skills === "object" ? s.skills : {};
  // Claude Code / ZCode plugin layout from <dataDir>/plugins (skills, commands, hooks, MCP).
  const pluginsDir = opts.pluginsDir || (dataDir ? path.join(String(dataDir), "plugins") : "");
  const disabled = Array.isArray(s?.plugins?.disabled) ? s.plugins.disabled : [];
  const allow = s?.plugins?.allow && typeof s.plugins.allow === "object" ? s.plugins.allow : {};
  const skillCap = Number(s?.plugins?.skillCap) > 0 ? Number(s.plugins.skillCap) : 30;
  const skillsDirCfg = skillsCfg.directory ? resolveSkillsDir(skillsCfg.directory, homeDir) : "";
  const watchedDirs = [
    pluginsDir,
    projectDir, homeDir,
    projectDir && path.join(projectDir, ".ketcode"), projectDir && path.join(projectDir, ".claude"),
    projectDir && path.join(projectDir, ".ketcode", "skills"), projectDir && path.join(projectDir, ".ketcode", "agents"),
    projectDir && path.join(projectDir, ".ketcode", "commands"),
    projectDir && path.join(projectDir, ".claude", "skills"), projectDir && path.join(projectDir, ".claude", "agents"),
    projectDir && path.join(projectDir, ".claude", "commands"),
    homeDir && path.join(homeDir, ".ketcode"), homeDir && path.join(homeDir, ".claude"),
    homeDir && path.join(homeDir, ".ketcode", "skills"), homeDir && path.join(homeDir, ".ketcode", "agents"),
    homeDir && path.join(homeDir, ".ketcode", "commands"),
    homeDir && path.join(homeDir, ".claude", "skills"), homeDir && path.join(homeDir, ".claude", "agents"),
    homeDir && path.join(homeDir, ".claude", "commands"),
    skillsDirCfg,
  ];
  const discoveryKey = JSON.stringify([
    projectDir || "", homeDir || "", pluginsDir || "", skillsDirCfg,
    disabled, allow, skillCap, skillsCfg.enabled === false, skillsCfg.autoLoad !== false,
    Array.isArray(opts.skills) ? "custom" : "disk",
  ]);
  const discovered = cachedDiscovery(discoveryKey, watchedDirs, () => {
    let pluginState = { plugins: [], commands: new Map(), skills: new Map() };
    try {
      if (pluginsDir) pluginState = require("../plugins.cjs").loadAll({ pluginsDir, disabled, allow, skillCap });
    } catch { /* plugins are optional */ }
    const pluginSkills = (pluginState.plugins || []).flatMap((p) => (p.skills || []).map((sk) => ({ ...sk, source: "plugin" })));
    let pluginAgents = (pluginState.plugins || []).flatMap((p) => (p.agents || []).map((a) => ({ ...a, plugin: p.id })));
    // Agent roles from ~/.claude/agents, ~/.ketcode/agents, <project>/.claude/agents, <project>/.ketcode/agents.
    try {
      const fileAgents = Array.from(require("../plugins.cjs").loadAgents({ projectDir, homeDir }).values());
      const seenAgents = new Set(fileAgents.map((a) => String(a.name || "").toLowerCase()));
      pluginAgents = [...fileAgents, ...pluginAgents.filter((a) => !seenAgents.has(String(a.name || "").toLowerCase()))];
    } catch { /* agents are optional */ }
    // Claude Code command folders (~/.claude/commands, <project>/.claude/commands) + plugins.
    const commandMap = new Map(pluginState.commands || []);
    try {
      const extraCommands = require("../plugins.cjs").loadCommands({ projectDir, homeDir });
      for (const [name, cmd] of extraCommands) commandMap.set(name, cmd);
    } catch { /* commands are optional */ }
    const skills = Array.isArray(opts.skills)
      ? opts.skills
      : skillsCfg.enabled === false
        ? []
        : loadSkills({
            workspaceDir: projectDir,
            homeDir,
            skillsDir: skillsDirCfg,
            extraSkills: pluginSkills,
          });
    return { pluginState, pluginAgents, commandMap, skills };
  });
  const { pluginState, pluginAgents, commandMap, skills } = discovered;
  const pluginCommands = Array.from(commandMap.values());
  const commandsCatalog = pluginCommands.length
    ? `\n--- Available slash commands (the user types /name; expand the matching command when useful) ---\n` +
      pluginCommands.slice(0, 20).map((c) => `${c.name}: ${c.description || ""}`).join("\n")
    : "";
  const agentsCatalog = pluginAgents.length
    ? `\n--- Available sub-agent roles (spawn_subagents agents[].agent) ---\n` +
      pluginAgents.slice(0, 20).map((a) => `${a.name}: ${a.description || ""}`).join("\n")
    : "";
  const skillsCatalog = buildSkillCatalog(skills) + commandsCatalog + agentsCatalog;
  const localSkillsCatalog = buildSkillCatalog(skills.slice(0, LOCAL_SKILLS_MAX_COUNT)).slice(0, LOCAL_SKILLS_CATALOG_CHARS);
  const skillMap = new Map(skills.map((sk) => [String(sk.name).toLowerCase(), sk]));

  // Skills: /skillname forces a skill; otherwise router pre-match picks up to 2.
  let effectiveUserText = userText;
  const selectedSkills = [];
  const selectSkill = (skill, reason) => {
    if (!skill || selectedSkills.length >= MAX_TURN_SKILLS) return;
    if (selectedSkills.some((x) => x.skill.name === skill.name)) return;
    selectedSkills.push({ skill, reason });
  };
  // Plugin slash command: /name args -> expanded command body (Claude Code compatible).
  const cmdMatch = /^\s*\/([A-Za-z0-9][A-Za-z0-9._:-]*)(?:[ \t]+|\r?\n|$)/.exec(effectiveUserText);
  if (cmdMatch && commandMap.has(cmdMatch[1])) {
    try {
      const cmd = commandMap.get(cmdMatch[1]);
      const argsText = effectiveUserText.slice(cmdMatch[0].length).trim();
      const expanded = require("../plugins.cjs").expandCommand(cmd, argsText);
      if (expanded) effectiveUserText = expanded;
      emit({ stage: `command: ${cmd.name}`, note: cmd.description || "plugin command" });
    } catch { /* command is optional */ }
  }
  const slash = parseSlashSkill(effectiveUserText, skills);
  if (slash.matched) {
    effectiveUserText = slash.text;
    selectSkill(slash.matched, "slash");
  }
  const skillStats = skillUsageStats(homeDir);
  if (skillsCfg.autoLoad !== false) {
    for (const match of matchSkills(effectiveUserText, skills, { stats: skillStats })) {
      if (selectedSkills.length >= MAX_TURN_SKILLS) break;
      selectSkill(match.skill, "router");
    }
  }
  for (const sel of selectedSkills) {
    loadedSkillNames.push(sel.skill.name);
    try { recordSkillUse(sel.skill.name, { homeDir, use: true, success: false }); } catch { /* best-effort */ }
    logEvent({ kind: "skill", skill: sel.skill.name, reason: sel.reason });
    newLog("skill_load", { skill: sel.skill.name, reason: sel.reason });
    emit({
      stage: `using skill: ${sel.skill.name}`,
      note: `using skill: ${sel.skill.name}`,
      skill: sel.skill.name,
      reason: sel.reason,
    });
  }
  if (slash.matched && !effectiveUserText.trim()) {
    effectiveUserText = `Use the ${slash.matched.name} skill.`;
  }
  const skillBodies = selectedSkills.map(({ skill }) => ({
    name: skill.name,
    dir: skill.dir || "",
    body: withKetToolMap(buildSkillLoadResult(skill).body),
  }));

  // Explicit "use coder" turns off the local model for the whole turn (parsed above, with
  // `allowLocal`); a typed /coder or /local wins over the auto router.
  // Fixed handoff: code picks the lane before the model runs. A typed /coder or /local wins.
  handoff = decideHandoff(effectiveUserText, { files: opts.files || opts.attachments || [] });
  if (handoff.ask) {
    // Routine date is missing: ask a short question now. Saving comes in a later batch.
    emit({ token: handoff.ask, textDelta: handoff.ask });
    emit({ done: true });
    return finishTurn({ ok: true, text: handoff.ask, toolResults: [], toolHistory: [], stopped: false, tier: "local" });
  }

  // Local summary model (serialized: one local call at a time). Used to compress older
  // tool output on long cloud tasks; skipped when local is off or "use coder" is set.
  const summarizeWithLocal = !allowLocal
    ? null
    : localCoreCall
      ? async (text) => {
          try {
            const r = await runLocalSerial(() =>
              localCoreCall({
                messages: [{
                  role: "user",
                  text: `Summarize this earlier coding-agent work. Keep file paths, decisions, errors, commands and remaining steps. Plain text, short.\n\n${String(text).slice(0, 14000)}`,
                }],
                systemPrompt: "You are a concise summarizer for a coding agent. Reply with plain text only.",
                maxTokens: 700,
                signal,
                onEvent: () => {},
              })
            );
            return r && !r.error ? String(r.text || "").trim() : "";
          } catch {
            return "";
          }
        }
      : typeof callLocal === "function"
        ? async (text) => {
            try {
              const r = await runLocalSerial(() =>
                callLocal({
                  prompt: `Summarize this earlier coding-agent work in plain text, short. Keep file paths, decisions, errors, and remaining steps:\n\n${String(text).slice(0, 14000)}`,
                  timeoutMs: 60000,
                })
              );
              return String(r?.text || r || "").trim();
            } catch {
              return "";
            }
          }
        : null;

  // Tier 0: Intent Gate
  // Per-chat summary: loaded on reopen and kept through compaction as a pinned system message.
  let history = require("./memory.cjs").withSummary(rawHistory, convSummary);

  const lastAssistant = [...history].reverse().find((h) => h && h.role === "assistant" && String(h.text ?? h.content ?? "").trim());
  const hasAttachments = (Array.isArray(images) && images.length > 0) || (Array.isArray(opts.files) && opts.files.length > 0);
  const hasHistoryWithTools = Array.isArray(rawHistory) && rawHistory.some((m) => m && (m.role === "tool" || (Array.isArray(m.toolCalls) && m.toolCalls.length > 0) || (Array.isArray(m.toolHistory) && m.toolHistory.length > 0)));
  const lastRawAssistant = [...(Array.isArray(rawHistory) ? rawHistory : [])].reverse().find((m) => m && m.role === "assistant");
  const lastAssistantEndedWithToolCall = Boolean(lastRawAssistant && Array.isArray(lastRawAssistant.toolCalls) && lastRawAssistant.toolCalls.length > 0);
  const route = await classifyIntent({
    userText: effectiveUserText,
    hasHistory: history.length > 0 || selectedSkills.length > 0,
    lastAssistantText: lastAssistant ? String(lastAssistant.text ?? lastAssistant.content ?? "") : "",
    hasAttachments,
    hasHistoryWithTools,
    lastAssistantEndedWithToolCall,
    callLocal: localHelper,
    onEvent: emit,
  });
  if (route.intent === "clarify" || (route.intent === "chat" && route.reply)) {
    emit({ token: route.reply });
    emit({ done: true });
    return finishTurn({ ok: true, text: route.reply, toolResults: [], stopped: false, intent: route.intent });
  }

  // Memory nudge (Hermes-style): hidden system note after 10 user turns with no
  // memory_write. Never emitted as a UI event, never delays the reply. The counter
  // lives per session when the host provides a Map, so it survives across turns.
  const memState = ctx && typeof ctx === "object" ? ctx : {};
  const turnStore = memState.memTurns && typeof memState.memTurns.get === "function" ? memState.memTurns : null;
  const prevMemTurns = turnStore ? Number(turnStore.get(sessionId)) || 0 : Number(memState._memTurns) || 0;
  const memTurns = prevMemTurns + 1;
  const setMemTurns = (n) => {
    memState._memTurns = n;
    if (turnStore) { try { turnStore.set(sessionId, n); } catch { /* ignore */ } }
  };
  const memNudge = require("./memory.cjs").memoryNudge({ turnsSinceWrite: memTurns, mode });
  if (memNudge) {
    // Wrap hidden notices in system-reminder tags (Letta-style) so small models see them as system text.
    const note = `<system-reminder>\n${memNudge}\n</system-reminder>`;
    history = [...history, { role: "system", content: note, text: note, pinned: true, memory: "memory_nudge" }];
    setMemTurns(0);
  } else {
    setMemTurns(memTurns);
  }

  // Plugin hooks (UserPromptSubmit): user-installed context feeds, capped and best-effort.
  if (pluginState.plugins && pluginState.plugins.length) {
    try {
      const { runPluginHooks } = require("../plugins.cjs");
      const hookResults = await runPluginHooks({
        plugins: pluginState.plugins,
        event: "UserPromptSubmit",
        context: { hook_event_name: "UserPromptSubmit", prompt: effectiveUserText, cwd: projectDir, session_id: sessionId },
        timeoutMs: 5000,
        maxChars: 4000,
      });
      const hookText = hookResults
        .filter((h) => h && h.ok && h.text)
        .map((h) => `[plugin ${h.plugin}] ${h.text}`)
        .join("\n")
        .slice(0, 4000);
      if (hookText) {
        const content = `--- Plugin hook context (UserPromptSubmit) ---\n${hookText}`;
        history = [...history, { role: "system", content, text: content, pinned: true, pluginHook: true }];
      }
    } catch { /* hooks are optional context */ }
  }

  const configuredMax = Number(maxTokens ?? s?.pipeline?.maxTokens ?? 0);
  const requestedMaxTokens = Number.isFinite(configuredMax) && configuredMax > 0 ? configuredMax : DEFAULT_MAX_TOKENS;
  // Local-first latency: ordinary chat gets a concise completion budget by default;
  // code/task loops and user-requested long-form answers retain the full configured cap.
  const performance = require("./performance.cjs");
  const effectiveMaxTokens = performance.budgetForTurn({
    configured: requestedMaxTokens,
    intent: route.intent,
    userText: effectiveUserText,
  });
  const reasoningEffort = performance.reasoningEffortForTurn({ intent: route.intent, userText: effectiveUserText });

  if (typeof callModel !== "function") {
    emit({ tier: tierForEntry(entries?.[0]), model: modelLabel });
    return finishTurn({ ok: true, text: "", toolResults: [], stopped: false });
  }

  // Tool hooks (PreToolUse / PostToolUse): same plugin list as UserPromptSubmit.
  // Exit code 2 from a PreToolUse hook blocks the tool call; stdout text becomes context.
  const hookPlugins = pluginState.plugins || [];
  const makeToolHook = (event) => async ({ toolName, args, result }) => {
    if (!hookPlugins.length) return null;
    try {
      const res = await require("../plugins.cjs").runPluginHooks({
        plugins: hookPlugins,
        event,
        context: {
          hook_event_name: event,
          tool_name: toolName,
          tool_input: args ?? {},
          cwd: projectDir,
          session_id: sessionId,
          ...(event === "PostToolUse" ? { tool_response: result ?? null } : {}),
        },
        timeoutMs: 5000,
        maxChars: 2000,
      });
      const blocked = res.find((h) => h && h.code === 2);
      if (blocked) {
        return { block: true, error: `Blocked by PreToolUse hook: ${String(blocked.stderr || blocked.text || "no reason given").slice(0, 300)}` };
      }
      const text = res
        .filter((h) => h && h.ok && h.text)
        .map((h) => `[plugin ${h.plugin}] ${h.text}`)
        .join("\n")
        .slice(0, 2000);
      return text ? { text } : null;
    } catch {
      return null;
    }
  };
  const preToolHook = makeToolHook("PreToolUse");
  const postToolHook = makeToolHook("PostToolUse");

  const customHandlers = {
    computer_use: (args) => require("../computer-use.cjs").runComputerUse(args || {}, {}),
    memory_profile: (args) => {
      const memory = require("./memory.cjs");
      const dir = opts.dataDir || ctx?.dataDir || dataDir || null;
      const action = String(args?.action || "view").toLowerCase();
      if (action === "view" || action === "list") return memory.readProfile({ dataDir: dir });
      const confirmSensitive = args?.confirm_sensitive === true;
      if (action === "add") return memory.addProfileEntry(args?.entry, { dataDir: dir, confirmSensitive });
      if (action === "update") return memory.updateProfileEntry(args?.index ?? args?.match, args?.entry, { dataDir: dir, confirmSensitive });
      if (action === "delete") return memory.deleteProfileEntry(args?.index ?? args?.match, { dataDir: dir });
      if (action === "clear") return memory.clearProfile({ dataDir: dir });
      return { ok: false, error: `Unknown memory_profile action: ${action}` };
    },
    memory_write: async (args) => {
      const memory = require("./memory.cjs");
      const key = String(args?.key ?? "").trim();
      const value = String(args?.value ?? "").trim();
      if (!key || !value) return { ok: false, error: "key and value are required" };
      const safety = memory.validateMemoryContent(`${key}: ${value}`);
      if (!safety.ok) return safety;
      if (memory.detectSensitivePersonal(`${key}: ${value}`) && args?.confirm_sensitive !== true) {
        return memory.sensitiveConfirmation(value);
      }
      const store = ctx?.memory;
      if (!store || typeof store.write !== "function") return { ok: false, error: "Memory store is not available" };
      try {
        const optsForWrite = {
          ...(args?.kind ? { kind: String(args.kind) } : {}),
          ...(args?.scope ? { scope: String(args.scope) } : {}),
          ...(Array.isArray(args?.tags) ? { tags: args.tags.map(String).slice(0, 12) } : {}),
          projectDir,
        };
        const res = await store.write(key, value, optsForWrite);
        if (res?.ok !== false && ctx && typeof ctx === "object") {
          ctx._memTurns = 0;
          if (ctx.memTurns && typeof ctx.memTurns.set === "function") { try { ctx.memTurns.set(sessionId, 0); } catch { /* ignore */ } }
        }
        return res && typeof res === "object" ? res : { ok: true, key };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    },
    memory_read: (args) => {
      const memory = require("./memory.cjs");
      const store = ctx?.memory;
      const key = args?.key;
      const query = String(args?.query ?? "").trim();
      try {
        if (key && store && typeof store.read === "function") {
          return { ok: true, text: store.read(key) };
        }
        if (query) {
          if (store && typeof store.recall === "function") {
            return { ok: true, query, text: store.recall({ query, projectDir }) || "(no matching memory)" };
          }
          const ranked = memory.recallMemoryBlock({ dataDir, projectDir, query });
          if (ranked) return { ok: true, query, text: ranked };
        }
        if (store && typeof store.read === "function") {
          const raw = store.read();
          if (query && raw) return { ok: true, query, text: memory.rankMemoryText(raw, query, { maxChars: 4000 }) };
          return { ok: true, text: raw };
        }
        const all = memory.recallMemoryBlock({ dataDir, projectDir, query: query || "", maxChars: 4000, limit: 50 });
        return { ok: true, text: all || (key ? "" : "") };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    },
    memory_forget: (args) => {
      const memory = require("./memory.cjs");
      const key = String(args?.key ?? "").trim();
      const match = String(args?.match ?? "").trim();
      const id = String(args?.id ?? "").trim();
      if (!key && !match && !id) return { ok: false, error: "Provide key, match, or id to forget" };
      try {
        let result = { ok: true, removed: [] };
        const store = ctx?.memory;
        if (store && typeof store.forget === "function") {
          const r = store.forget({ key, match, id, projectDir });
          if (r && typeof r === "object") result = r;
        } else if (store && typeof store.delete === "function" && key) {
          store.delete(key);
          result = { ok: true, removed: [{ key, scope: "global" }] };
        }
        // Also remove from on-disk stores (covers hosts whose memory object cannot forget).
        if (!result.removed || !result.removed.length) {
          const fr = memory.forgetMemory({ dataDir, projectDir, key, match, id });
          result = { ok: true, removed: fr.removed || [], count: fr.count || 0 };
        }
        return { ...result, ok: true, count: result.count ?? (result.removed || []).length };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    },
    pc_maintenance: async (args) => {
      const m = require("../maintenance.cjs");
      const action = String(args?.action || "scan").toLowerCase();
      if (action === "scan") {
        const r = await m.scan({});
        return { ok: true, ...r };
      }
      const r = await m.run({ cleaner: ctx?.cleaner, categories: ctx?.settings?.get?.().autoClean?.categories });
      return { ok: r?.ok !== false, summary: typeof m.summarize === "function" ? m.summarize(r) : undefined, steps: r?.steps, after: r?.after };
    },
    clean_laptop: async (args) => {
      const cleaner = ctx?.cleaner;
      if (!cleaner) return { ok: false, error: "Cleaner unavailable in this build." };
      const ids = Array.isArray(args?.categories) && args.categories.length ? args.categories : (ctx?.settings?.get?.().autoClean?.categories || []);
      if (args?.apply === true || args?.apply === "true") {
        const report = await cleaner.clean(ids, {});
        return { ok: true, applied: true, report, summary: typeof cleaner.summarize === "function" ? cleaner.summarize(report) : undefined };
      }
      const report = await cleaner.scan(ids, {});
      const totals = report.reduce((s, c) => ({ files: s.files + (c.files || 0), bytes: s.bytes + (c.bytes || 0) }), { files: 0, bytes: 0 });
      return { ok: true, dryRun: true, report, totals, summary: typeof cleaner.summarize === "function" ? cleaner.summarize(report.map((c) => ({ ...c, filesRemoved: c.files, bytesFreed: c.bytes, errors: c.error ? [c.error] : [] }))) : undefined, note: "Dry run. Ask me to clean it, or confirm in the approval card." };
    },
    summarize_context: async (args) => {
      const text = String(args?.text || "").trim();
      if (!text) return { ok: false, error: "text is required" };
      if (!allowLocal) return { ok: false, error: "Local Qwen is off for this turn because 'use coder' is on." };
      if (typeof summarizeWithLocal !== "function") return { ok: false, error: "Local Qwen is not available" };
      try {
        const summary = String((await summarizeWithLocal(text.slice(0, 12000))) || "").trim();
        return { ok: true, summary: summary || "(no summary produced)" };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    },
    search_chats: (args) =>
      require("./memory.cjs").searchChats(args?.query, {
        dataDir: opts.dataDir || ctx?.dataDir || dataDir || null,
        sessions: ctx?.sessions || null,
        limit: args?.limit,
      }),
    load_skill: (args) => {
      const name = String(args?.name || "").trim().toLowerCase();
      const skill = skillMap.get(name);
      if (!skill) {
        const names = skills.map((sk) => sk.name);
        return {
          ok: false,
          error: names.length
            ? `Unknown skill '${name || "(empty)"}'. Valid skills: ${names.join(", ")}`
            : `Unknown skill '${name || "(empty)"}'. No skills are installed.`,
        };
      }
      if (skill.disableModelInvocation) {
        return { ok: false, error: `Skill '${skill.name}' is user-only. Ask the user to type /${skill.name}.` };
      }
      logEvent({ kind: "skill", skill: skill.name, reason: "tool" });
      newLog("skill_load", { skill: skill.name, reason: "tool" });
      return buildSkillLoadResult(skill);
    },
    skill_save: (args) => {
      const res = saveSkill({
        name: args?.name,
        description: args?.description,
        body: args?.body,
        tags: args?.tags,
        scope: args?.scope,
        homeDir,
        projectDir,
        skillsDir: skillsCfg.directory ? resolveSkillsDir(skillsCfg.directory, homeDir) : "",
      });
      if (res?.ok) {
        logEvent({ kind: "skill_save", skill: res.name, scope: res.scope });
        newLog("skill_save", { skill: res.name, scope: res.scope, updated: !!res.updated });
      }
      return res;
    },
    web_consult: (args) =>
      consultFrontier({ args, projectDir, fullAccess, askWeb: askWeb || ctx?.askWeb, signal, onEvent: emit }),
    plan_task: async (args) => {
      const goal = String(args?.goal || args?.task || args?.prompt || "").trim();
      if (!goal) return { ok: false, error: "goal is required" };
      if (!plannerCall && !(allowLocal && serialLocalCall)) {
        return { ok: false, error: "No Planner model is set. Pick one in Settings → Models → Task models." };
      }
      emit({ stage: "Planning", note: "Planner is reasoning about the task" });
      const planned = await runPlanner({
        userText: `${goal}${args?.context ? `\n\nContext:\n${String(args.context).slice(0, 2000)}` : ""}`,
        projectDir,
        mode,
        repoMap: loadRepoMap(projectDir),
        plannerCall: plannerCall ? firstReplyTimeout(plannerCall, 45000) : null,
        localCall: allowLocal ? serialLocalCall : null,
        signal,
      });
      if (planned.aborted || signal?.aborted) return { ok: false, aborted: true, error: "aborted" };
      if (!planned.ok) return { ok: false, error: planned.error || "Planner gave no plan" };
      newLog("plan", { by: planned.by, chars: planned.plan.length, via: "plan_task" });
      return { ok: true, plan: planned.plan, by: planned.by };
    },
    spawn_subagent: (args) =>
      runSubagents({
        args,
        maxWorkers: subagentCap,
        maxSteps,
        projectDir,
        mode,
        alwaysAllowed,
        fullAccess,
        onAsk: ctx?.onAsk || null,
        onRepoMapRefresh: ctx?.onRepoMapRefresh || null,
        callModel,
        callFor: callForTier,
        pluginAgents,
        skillsCatalog,
        profileBlock,
        homeDir,
        customHandlers,
        extraTools: extraToolDefs,
        preToolHook,
        postToolHook,
        onEvent: emit,
        signal,
        depth: 0,
        allowLocal,
        summarizeOlder: summarizeWithLocal,
      }),
    spawn_subagents: (args) =>
      runSubagents({
        args,
        maxWorkers: subagentCap,
        maxSteps,
        projectDir,
        mode,
        alwaysAllowed,
        fullAccess,
        onAsk: ctx?.onAsk || null,
        onRepoMapRefresh: ctx?.onRepoMapRefresh || null,
        callModel,
        callFor: callForTier,
        pluginAgents,
        skillsCatalog,
        profileBlock,
        homeDir,
        customHandlers,
        extraTools: extraToolDefs,
        preToolHook,
        postToolHook,
        onEvent: emit,
        signal,
        depth: 0,
        allowLocal,
        summarizeOlder: summarizeWithLocal,
      }),
  };
  // Host-provided tools (for example MCP tools from plugins): { name, description, inputSchema, handler }.
  const extraToolList = (Array.isArray(extraTools) ? extraTools : []).filter((t) => t && t.name && typeof t.handler === "function");
  const extraToolDefs = extraToolList.map(({ handler, ...def }) => def);
  for (const t of extraToolList) customHandlers[t.name] = t.handler;

  // Approval bridge: use ctx.onAsk when provided, else main.cjs's requestApproval card.
  const onAsk =
    typeof ctx?.onAsk === "function"
      ? ctx.onAsk
      : typeof ctx?.requestApproval === "function"
        ? (req) => ctx.requestApproval({ name: req.toolName, args: req.args, tool: req.toolName, signal })
        : null;

  const localWorker = isLocalEntry(entries?.[0] || null);
  const gateway = createToolGateway({
    projectDir,
    mode,
    alwaysAllowed,
    fullAccess,
    onAsk,
    onBeforeEdit: typeof opts.onBeforeEdit === "function" ? opts.onBeforeEdit : null,
    onRepoMapRefresh: ctx?.onRepoMapRefresh || null,
    customHandlers,
    // Local models get smaller tool results (spilled to disk above the cap) for faster prompts.
    readCharBudget: localWorker ? LOCAL_READ_CHAR_BUDGET : null,
    persistThreshold: localWorker ? LOCAL_PERSIST_RESULT_THRESHOLD : null,
    postEditSyntaxCheck: true,
    postEditTsc: Boolean(s?.agent?.postEditCheck),
    preToolHook,
    postToolHook,
    dataDir: opts.dataDir || ctx?.dataDir || dataDir || null,
  });

  // Tier 0: Role Routing
  // - Role tiers (live app): Chat replies, Planner plans, Coder/Subagent works with tools,
  //   Local core is the quiet fallback and runs alone (one local call at a time).
  // - Legacy path (no opts.makeCaller): cloud for no-tool chat, local for tool work, web consult for big tasks.
  const askWebFnForRole = askWeb || ctx?.askWeb;
  const hasTools =
    opts.hasTools !== undefined
      ? Boolean(opts.hasTools)
      : route.intent === "task";
  const isBigTask =
    Boolean(opts.isBigTask) ||
    /\b(refactor|redesign|architect|migrate|multi-file|across\s+files|plan\s+and\s+implement)\b/i.test(effectiveUserText);
  const roleDecision = routeRole({
    userText: effectiveUserText,
    hasTools,
    isBigTask,
    cloudAvailable: typeof callModel === "function",
    localAvailable: typeof callLocal === "function",
    webConsultAvailable: !useTiers && typeof askWebFnForRole === "function",
  });

  if (handoff && !override.force && (handoff.worker === "local" || handoff.worker === "cloud")) {
    const canLocal = allowLocal && typeof callLocal === "function";
    const canCloud = typeof callModel === "function";
    if (handoff.worker === "local" ? canLocal : canCloud) {
      roleDecision.role = handoff.worker === "local" ? "local" : "coder";
      roleDecision.reason = handoff.reason;
    }
  }
  let activeTier = roleDecision.role === "cloud" ? "cloud" : "local";
  let fallbackFrom;
  let workerCall = null; // the caller the turn actually used (handed to a Frontier rescue pass)
  let backgroundCorrection;
  let tier1;
  let twoModelHandled = false;

  if (!useTiers) {
  if (roleDecision.role === "web_consult" && typeof askWebFnForRole === "function") {
    emit({ tier: "web_consult", stage: "Consulting Frontier for step plan" });
    try {
      const planRes = await askWebFnForRole({
        prompt: `Create a concise, numbered step-by-step implementation plan for:\n\n${effectiveUserText}`,
        signal,
      });
      if (planRes?.ok && planRes?.text) {
        effectiveUserText = `${effectiveUserText}\n\n[Frontier Plan]\n${planRes.text}`;
      }
    } catch {
      /* proceed locally if Web Consult fails */
    }
    activeTier = typeof callLocal === "function" ? "local" : "cloud";
  }

  // Send every route through the same adapter (adapters.callModel) so it gets the
  // same message format, logging and fallback. callLocal is prompt-based and must
  // not be used as a full model for a turn.
  const primaryCallModel = callModel;

  emit({ tier: activeTier, model: activeTier === "cloud" ? modelLabel : undefined, role: activeTier });

  // Tier 1: Free Cloud / Local Core Loop
  tier1 = undefined;
  try {
    tier1 = await runCoreLoop({
      userText: effectiveUserText,
      history,
      mode,
      projectDir,
      fullAccess,
      gateway,
      callModel: primaryCallModel,
      onEvent: emit,
      signal,
      images,
      maxTokens: effectiveMaxTokens,
      reasoningEffort,
      contextTokens: promptContextTokens,
      maxSteps,
      skillsCatalog,
      skillBodies,
      profileBlock,
      summarizeOlder: summarizeWithLocal,
      eventLog,
      extraTools: extraToolDefs,
      homeDir,
      weakModel,
      requiresNamedSource: Boolean(handoff && handoff.needsNamedSource),
    });
  } catch (err) {
    if (activeTier === "cloud" && allowLocal && typeof callLocal === "function") {
      activeTier = "local";
      fallbackFrom = "cloud";
      const partialHistory = Array.isArray(err?.toolHistory) ? err.toolHistory : [];
      const partialResults = Array.isArray(err?.toolResults) ? err.toolResults : [];
      logEvent({ kind: "fallback", from: "cloud", to: "local", reason: String(err?.message || "error") });
      newLog("fallback", { fallbackFrom: "cloud", from: "cloud", to: "local", reason: String(err?.message || "error") });
      emit({
        tier: "local",
        fallbackFrom: "cloud",
        stage: `Cloud failed (${err?.message || "error"}); falling back to Local Qwen`,
      });
      tier1 = await runCoreLoop({
        userText: effectiveUserText,
        history: partialHistory.length ? [...(Array.isArray(history) ? history : []), ...partialHistory] : history,
        mode,
        projectDir,
        fullAccess,
        gateway,
        callModel: callLocal,
        onEvent: emit,
        signal,
        images,
        maxTokens: effectiveMaxTokens,
        reasoningEffort,
        contextTokens: promptContextTokens,
        maxSteps,
        skillsCatalog: localSkillsCatalog,
        skillsCatalogCap: LOCAL_SKILLS_CATALOG_CHARS,
        skillBodies,
        profileBlock,
        eventLog,
        extraTools: [],
        toolAllowlist: localTools,
        homeDir,
        weakModel,
        requiresNamedSource: Boolean(handoff && handoff.needsNamedSource),
      });
      if (partialResults.length) {
        tier1 = { ...tier1, toolResults: [...partialResults, ...(tier1.toolResults || [])], toolHistory: [...partialHistory, ...(tier1.toolHistory || [])] };
      }
    } else {
      throw err;
    }
  }

  // Fallback: if the chosen local worker returned nothing (e.g. unreachable), try cloud.
  if (
    activeTier === "local" &&
    !signal?.aborted &&
    typeof callModel === "function" &&
    !(tier1?.text || "").trim()
  ) {
    activeTier = "cloud";
    fallbackFrom = "local";
    logEvent({ kind: "fallback", from: "local", to: "cloud", reason: "local returned empty" });
    newLog("fallback", { fallbackFrom: "local", from: "local", to: "cloud", reason: "local returned empty" });
    emit({ tier: "cloud", fallbackFrom: "local", stage: "Local worker returned nothing; falling back to cloud" });
    // Cloud must NOT repeat writes/commands already executed by the local worker.
    // Only when the local worker actually ran tools do we hand over that history and
    // disable tools so cloud just finishes the answer; otherwise (e.g. offline local)
    // cloud runs normally with its own tools.
    const localToolHistory = Array.isArray(tier1?.toolHistory) ? tier1.toolHistory : [];
    const ranTools = localToolHistory.length > 0;
    tier1 = await runCoreLoop({
      userText: effectiveUserText,
      history: ranTools ? [...(Array.isArray(history) ? history : []), ...localToolHistory] : history,
      mode,
      projectDir,
      fullAccess,
      gateway,
      callModel,
      onEvent: emit,
      signal,
      images,
      maxTokens: effectiveMaxTokens,
      reasoningEffort,
      contextTokens: promptContextTokens,
      maxSteps,
      skillsCatalog,
      skillBodies,
      profileBlock,
      eventLog,
      disableTools: ranTools,
      extraTools: extraToolDefs,
      homeDir,
      weakModel,
      requiresNamedSource: Boolean(handoff && handoff.needsNamedSource),
    });
  }
  } else {
    // ----- Role tiers: Chat / Planner / Coder-Subagent / Local core -----
    const localContextBudget = localEntry
      ? promptBudgetTokens(localEntry, opts.localContextTokens ?? contextTokensFor(localEntry))
      : promptContextTokens;
    const localLoopCall = serialLocalCall;
    const runLoop = (callFn, { contextTokensIn = promptContextTokens, historyOverride, userTextOverride, localLean = false } = {}) =>
      runCoreLoop({
        userText: userTextOverride ?? effectiveUserText,
        history: historyOverride ?? history,
        mode,
        projectDir,
        fullAccess,
        gateway,
        callModel: callFn,
        onEvent: emit,
        signal,
        images,
        maxTokens: effectiveMaxTokens,
        reasoningEffort,
        contextTokens: contextTokensIn,
        maxSteps,
        skillsCatalog: localLean ? localSkillsCatalog : skillsCatalog,
        skillsCatalogCap: LOCAL_SKILLS_CATALOG_CHARS,
        skillBodies,
        profileBlock,
        summarizeOlder: summarizeWithLocal,
        eventLog,
        extraTools: localLean ? [] : extraToolDefs,
        toolAllowlist: localLean ? localTools : null,
        homeDir,
        weakModel,
        requiresNamedSource: Boolean(handoff && handoff.needsNamedSource),
      });
    const emptyResult = (r) =>
      !r || r.ok === false || Boolean(r.error) || (!String(r.text || "").trim() && !(Array.isArray(r.toolResults) && r.toolResults.length > 0));

    // Two-model orchestration only activates in legacy `local-first` strategy.
    const localCoderAvailable = Boolean(localCoreCall) || (coderEntry && isLocalEntry(coderEntry));
    const twoModelOrchestrate =
      useTiers &&
      strategy === "local-first" &&
      plannerCall &&
      localCoderAvailable &&
      route.intent === "task" &&
      !override.noLocalFallback &&
      mode !== "plan" &&
      !isPlanRequest(effectiveUserText) &&
      !(s?.pipeline?.disableTwoModelSplit);
    if (twoModelOrchestrate) {
      emit({ tier: "planner", stage: "Two-model orchestration", note: "cloud plans, splits; local Qwen4 + cloud execute" });
      try {
        tier1 = await runTwoModelTurn({
          goal: effectiveUserText,
          history,
          runLoop,
          localLoopCall: serialLocalCall,
          cloudCall: coderCall || chatCall,
          plannerCall,
          verifierCall,
          localContextBudget,
          promptContextTokens,
          emit, signal, projectDir, mode,
          settings: s,
        });
        twoModelHandled = true;
      } catch (err) {
        logEvent({ kind: "two_model_fallback", error: String(err?.message || err) });
        newLog("two_model_fallback", { error: String(err?.message || err).slice(0, 200) });
        emit({ stage: "Two-model fallback", note: `Orchestrator failed (${String(err?.message || err).slice(0, 120)}); using standard routing` });
        tier1 = null;
      }
    }
    if (!twoModelHandled) {
    // 1) Planner: Plan mode, big tasks or an explicit plan request.
    if ((mode === "plan" || isBigTask || isPlanRequest(effectiveUserText)) && (plannerCall || (allowLocal && localLoopCall))) {
      emit({ stage: "Planning", note: "Planner is writing the plan" });
      const planned = await runPlanner({
        userText: effectiveUserText,
        projectDir,
        mode,
        repoMap: loadRepoMap(projectDir),
        plannerCall: plannerCall ? firstReplyTimeout(plannerCall, 45000) : null,
        localCall: allowLocal ? localLoopCall : null,
        signal,
      });
      if (planned.aborted || signal?.aborted) {
        return finishTurn({ ok: false, aborted: true, text: "", toolResults: [], toolHistory: [] });
      }
      if (planned.ok && planned.plan) {
        emit({ tier: "planner", model: planned.model || plannerEntry?.model || localEntry?.model || modelLabel });
        newLog("plan", { by: planned.by, chars: planned.plan.length, via: mode === "plan" ? "plan-mode" : "task" });
        if (mode === "plan") {
          emit({ token: planned.plan });
          emit({ done: true });
          return finishTurn({ ok: true, text: planned.plan, toolResults: [], stopped: false, intent: "task", tier: "planner" });
        }
        effectiveUserText = `${effectiveUserText}\n\n[Planner plan — follow these steps]\n${planned.plan}`;
      } else {
        emit({ stage: "Planner", note: "Planner gave no plan — the chat model continues" });
      }
    }

    // 2) Hybrid strategy selection (auto / cloud-first / local-first) with circuit breaker.
    const cloudCandidateEntry = [coderEntry, chatEntry, ...(Array.isArray(entries) ? entries : [])].find((e) => e && !isLocalEntry(e)) || null;
    const cloudReady = Boolean(cloudCandidateEntry || ((coderEntry || chatEntry) && !isLocalEntry(coderEntry || chatEntry)));
    const localReady = Boolean(localLoopCall || (localEntry && isLocalEntry(localEntry)));
    const cloudHealthy = !cloudHealth.isOpen();
    const decision = applyWorker(pickWorker({
      strategy,
      intent: route.intent,
      uncertain: Boolean(route.uncertain),
      hasTools,
      hasAttachments,
      hasHistoryWithTools,
      lastAssistantEndedWithToolCall,
      force: override.force,
      cloudReady,
      localReady,
      cloudHealthy,
    }), handoff);
    if (decision.reason === "cloud-unavailable-circuit-open") {
      emit({ stage: "Cloud unavailable, using Local", note: "Cloud circuit breaker open — using Local" });
    }
    const wantedEntry = decision.worker === "cloud"
      ? (coderEntry && !isLocalEntry(coderEntry) ? coderEntry : chatEntry && !isLocalEntry(chatEntry) ? chatEntry : cloudCandidateEntry || entries?.[0])
      : (localEntry || chatEntry || entries?.[0]);
    const pickedLocal = decision.worker === "local";
    turnModel = wantedEntry?.model || modelLabel;
    const primaryFn = pickedLocal
      ? (localLoopCall || coderCall || chatCall)
      : (coderEntry && !isLocalEntry(coderEntry)
          ? coderCall
          : chatEntry && !isLocalEntry(chatEntry)
            ? chatCall
            : callModel || chatCall);
    workerCall = primaryFn || callModel;
    const visionEntry = localEntry && supportsVision(localEntry) ? localEntry : null;

    if (!pickedLocal && allowLocal && images?.length && localLoopCall && visionEntry) {
      // The local model is the vision helper: image turns run on local when it can see images.
      activeTier = "local";
      emit({ tier: "local", model: localEntry?.model || modelLabel, role: "local" });
      try {
        tier1 = await runLoop(localLoopCall, { contextTokensIn: localContextBudget, localLean: true });
      } catch (err) {
        if (err?.aborted || signal?.aborted || err?.name === "AbortError") throw err;
        tier1 = {
          ok: false,
          text: "",
          toolResults: Array.isArray(err?.toolResults) ? err.toolResults : [],
          toolHistory: Array.isArray(err?.toolHistory) ? err.toolHistory : [],
          error: String(err?.message || err),
        };
      }
    } else if (!pickedLocal) {
      activeTier = "cloud";
      const roleTier = decision.role === "chat" ? "chat" : "coder";
      emit({ tier: roleTier, model: wantedEntry?.model || modelLabel, role: roleTier, routeReason: decision.reason });
      const cloudPrimary = firstReplyTimeout(primaryFn, 90000);
      try {
        tier1 = await runLoop(cloudPrimary);
        if (emptyResult(tier1) || Boolean(tier1?.error)) {
          cloudHealth.recordFailure(tier1?.error || "cloud returned empty");
        } else {
          cloudHealth.recordSuccess();
        }
      } catch (err) {
        if (err?.aborted || signal?.aborted || err?.name === "AbortError") throw err;
        cloudHealth.recordFailure(String(err?.message || err));
        tier1 = {
          ok: false,
          text: "",
          toolResults: Array.isArray(err?.toolResults) ? err.toolResults : [],
          toolHistory: Array.isArray(err?.toolHistory) ? err.toolHistory : [],
          error: String(err?.message || err),
        };
      }
      // Quiet takeover: when cloud fails, times out, returns nothing, or errors on a malformed
      // tool call, let the local core model (Qwen4) continue instead of dying mid-turn —
      // UNLESS the user explicitly forbade local Qwen for this turn.
      const cloudFailed = emptyResult(tier1) || Boolean(tier1?.error);
      if (!signal?.aborted && cloudFailed && localLoopCall && allowLocal) {
        activeTier = "local";
        fallbackFrom = roleTier;
        const reason = String(tier1?.error || "cloud returned nothing").slice(0, 200);
        const partialHistory = Array.isArray(tier1?.toolHistory) ? tier1.toolHistory : [];
        const partialResults = Array.isArray(tier1?.toolResults) ? tier1.toolResults : [];
        logEvent({ kind: "fallback", from: roleTier, to: "local", reason });
        newLog("fallback", { fallbackFrom: roleTier, from: roleTier, to: "local", reason });
        emit({ tier: "local", fallbackFrom: roleTier, stage: `Cloud failed (${reason}); local core is taking over` });
        try {
          const fallbackRes = await runLoop(localLoopCall, {
            contextTokensIn: localContextBudget,
            historyOverride: partialHistory.length ? [...(Array.isArray(history) ? history : []), ...partialHistory] : undefined,
            localLean: true,
          });
          tier1 = partialResults.length
            ? { ...fallbackRes, toolResults: [...partialResults, ...(fallbackRes?.toolResults || [])], toolHistory: [...partialHistory, ...(fallbackRes?.toolHistory || [])] }
            : fallbackRes;
        } catch (err) {
          if (err?.aborted || signal?.aborted || err?.name === "AbortError") throw err;
          // Both workers failed: never throw out of the turn. Keep partial work and let the
          // caller turn the empty text into the standard retry message.
          const fbResults = Array.isArray(err?.toolResults) ? err.toolResults : [];
          const fbHistory = Array.isArray(err?.toolHistory) ? err.toolHistory : [];
          tier1 = {
            ...(tier1 || {}),
            ok: false,
            text: String(tier1?.text || ""),
            toolResults: [...partialResults, ...fbResults],
            toolHistory: [...partialHistory, ...fbHistory],
            error: String(err?.message || err),
          };
        }
      }
    } else {
      // The chosen model is the local model itself: run it (one local call at a time).
      activeTier = "local";
      emit({ tier: "local", model: wantedEntry?.model || modelLabel, role: "local", routeReason: decision.reason });
      try {
        tier1 = await runLoop(localLoopCall || primaryFn, { contextTokensIn: localContextBudget, localLean: true });
      } catch (err) {
        if (err?.aborted || signal?.aborted || err?.name === "AbortError") throw err;
        tier1 = {
          ok: false,
          text: "",
          toolResults: Array.isArray(err?.toolResults) ? err.toolResults : [],
          toolHistory: Array.isArray(err?.toolHistory) ? err.toolHistory : [],
          error: String(err?.message || err),
        };
      }
      // Local returned nothing: try a cloud model, never repeat tools it already ran.
      // Pick a real cloud caller (the Chat role can itself be the local model).
      const cloudCandidate = [coderEntry, chatEntry, ...(Array.isArray(entries) ? entries : [])].find((e) => e && !isLocalEntry(e)) || null;
      const cloudFallbackFn = cloudCandidate
        ? makeRoleCaller(cloudCandidate) || (typeof callModel === "function" ? callModel : null)
        : typeof callModel === "function" && !isLocalEntry(entries?.[0])
          ? callModel
          : null;
      if (!signal?.aborted && emptyResult(tier1) && typeof cloudFallbackFn === "function" && decision.fallback === "cloud") {
        const localToolHistory = Array.isArray(tier1?.toolHistory) ? tier1.toolHistory : [];
        const ranTools = localToolHistory.length > 0;
        activeTier = "cloud";
        fallbackFrom = "local";
        logEvent({ kind: "fallback", from: "local", to: "cloud", reason: "local returned empty" });
        newLog("fallback", { fallbackFrom: "local", from: "local", to: "cloud", reason: "local returned empty" });
        emit({ tier: "cloud", fallbackFrom: "local", stage: "Local worker returned nothing; falling back to cloud" });
        try {
          tier1 = await runCoreLoop({
            userText: effectiveUserText,
            history: ranTools ? [...(Array.isArray(history) ? history : []), ...localToolHistory] : history,
            mode,
            projectDir,
            fullAccess,
            gateway,
            callModel: firstReplyTimeout(cloudFallbackFn, 45000),
            onEvent: emit,
            signal,
            images,
            maxTokens: effectiveMaxTokens,
            reasoningEffort,
            contextTokens: promptContextTokens,
            maxSteps,
            skillsCatalog,
            skillBodies,
            profileBlock,
            summarizeOlder: summarizeWithLocal,
            eventLog,
            disableTools: ranTools,
            extraTools: extraToolDefs,
            homeDir,
            weakModel,
            requiresNamedSource: Boolean(handoff && handoff.needsNamedSource),
          });
        } catch (err) {
          if (err?.aborted || signal?.aborted || err?.name === "AbortError") throw err;
          // Local and its cloud fallback both failed: return a normal error result.
          const fbResults = Array.isArray(err?.toolResults) ? err.toolResults : [];
          const fbHistory = Array.isArray(err?.toolHistory) ? err.toolHistory : [];
          tier1 = {
            ...(tier1 || {}),
            ok: false,
            text: String(tier1?.text || ""),
            toolResults: [...(Array.isArray(tier1?.toolResults) ? tier1.toolResults : []), ...fbResults],
            toolHistory: [...localToolHistory, ...fbHistory],
            error: `${tier1?.error ? `${tier1.error}; ` : ""}cloud fallback: ${String(err?.message || err)}`,
          };
        }
      }
      }
    }
    }

  if (
    activeTier === "cloud" &&
    !useTiers &&
    roleDecision.backgroundReview &&
    typeof localHelper === "function" &&
    tier1?.text &&
    !tier1.aborted
  ) {
    const review = await reviewCloudAnswer({
      userText: effectiveUserText,
      cloudAnswer: tier1.text,
      callLocal: localHelper,
    });
    if (review.hasError && review.correction) {
      backgroundCorrection = review.correction;
      emit({
        tier: "local_critic",
        backgroundCorrection: review.correction,
        token: `\n\n> **Local Qwen review:** ${review.correction}`,
      });
    }
  }

  if (tier1.aborted) return finishTurn(tier1);

  const editedFilesOf = (toolResults) =>
    Array.from(
      new Set(
        (toolResults || [])
          .filter((t) => (t.name === "edit_file" || t.name === "write_file") && t.result?.ok)
          .map((t) => String(t.args?.path || ""))
          .filter(Boolean)
      )
    );

  // Tier 0: Diff Critic
  let editedFiles = editedFilesOf(tier1.toolResults);
  let criticRes = { ok: true, issues: [], diff: "" };
  let criticRejections = 0;
  if (editedFiles.length > 0) {
    criticRes = await reviewEdits({
      userText: effectiveUserText,
      projectDir,
      editedFiles,
      isVerified: Boolean(tier1.isVerified),
      callLocal: localHelper,
    });
    if (!criticRes.ok) criticRejections = 1;
    const cpId =
      opts.checkpointId ||
      (typeof gateway.getCheckpointId === "function" ? gateway.getCheckpointId() : null) ||
      (typeof opts.getCheckpointId === "function" ? opts.getCheckpointId() : null) ||
      null;
    emit({
      diff: {
        files: editedFiles,
        patch: criticRes.diff || "",
        checkpointId: cpId,
      },
    });
  }

  // Independent cloud verification (THIRD model) on the standard routing path ONLY. The
  // orchestration path already runs a full verify+fix loop inside runTwoModelTurn, so we
  // skip it here to avoid double-running the verifier. The local diff critic + Frontier
  // rescue above remain the fixers for this path.
  if ((tier1.toolResults || []).length > 0 && typeof verifierCall === "function" && !signal?.aborted && !twoModelHandled) {
    const v = await verifyWithCloud({ verifierCall, goal: effectiveUserText, planText: "", toolResults: tier1.toolResults, signal });
    if (v.ran && !v.ok) {
      emit({ stage: "Cloud verifier", note: "Independent reviewer flagged issues: " + String(v.issues || "").slice(0, 200) });
    }
  }

  // Tier 2: Frontier Web AI Surgical Rescue (max 2 passes per turn, real stall signals only)
  const askWebFn = askWeb || ctx?.askWeb;
  let escalations = 0;
  let current = tier1;
  // Stall signals apply to the latest pass only; accumulated results are kept for the return value.
  let passToolResults = tier1.toolResults || [];
  while (escalations < MAX_ESCALATIONS && typeof askWebFn === "function") {
    if (signal?.aborted) break;
    const stall = detectStall({
      toolResults: passToolResults,
      steps: current.steps || 0,
      maxSteps,
      emptyReplyCount: current.emptyReplies || 0,
      stopped: current.stopped === true,
      lastStepHadToolCalls: current.lastStepHadToolCalls === true,
      criticRejected: editedFiles.length > 0 && criticRes.ok === false,
      criticRejectionCount: criticRejections,
      criticIssues: (criticRes.issues || []).join("\n"),
    });
    if (!stall.stalled) break;

    const brief = buildEscalationBrief({
      userText: effectiveUserText,
      history,
      toolResults: current.toolResults || [],
      editedFiles,
      stallReason: stall.reason,
    });
    const frontierRes = await consultFrontier({
      args: {
        question: brief.text,
        files: editedFiles.length ? editedFiles : brief.filesInspected.slice(0, 6),
        error_trace: stall.reason,
      },
      projectDir,
      fullAccess,
      askWeb: askWebFn,
      signal,
      onEvent: emit,
    });
    if (signal?.aborted || frontierRes?.aborted) {
      return finishTurn({
        ok: false,
        aborted: true,
        text: current.text || "",
        toolResults: current.toolResults || [],
        toolHistory: current.toolHistory || [],
        steps: current.steps || 0,
        stopped: current.stopped === true,
      });
    }

    const check = frontierRes?.ok
      ? validateAdvice(frontierRes.answer)
      : { ok: false, reason: frontierRes?.error || "no answer" };
    if (!check.ok) {
      // Reject bad advice: log it, inject nothing, and continue on Tier 1.
      logEvent({
        kind: "escalation",
        decision: "reject",
        trigger: stall.kind,
        reason: check.reason,
        stallReason: stall.reason,
        service: frontierRes?.service || null,
      });
      newLog("escalation", {
        decision: "reject",
        trigger: stall.kind,
        reason: check.reason,
        stall_reason: stall.reason,
        service: frontierRes?.service || null,
      });
      emit({ stage: "Frontier", note: `Frontier advice rejected: ${check.reason}` });
      current = { ...current, escalationRejected: check.reason, text: current.text || "" };
      tier1 = current;
      break;
    }

    logEvent({
      kind: "escalation",
      decision: "accept",
      trigger: stall.kind,
      reason: stall.reason,
      service: frontierRes?.service || null,
      adviceChars: check.text.length,
    });
    newLog("escalation", {
      decision: "accept",
      trigger: stall.kind,
      reason: stall.reason,
      service: frontierRes?.service || null,
      advice_chars: check.text.length,
    });

    const rescueTurn = await runCoreLoop({
      userText: `${effectiveUserText}\n\n${ADVISOR_TAG}\n${check.text}`,
      // Give the rescue pass everything the failed attempt did, and the same worker caller.
      history: [...(Array.isArray(history) ? history : []), ...(current.toolHistory || [])],
      mode,
      projectDir,
      fullAccess,
      gateway,
      callModel: workerCall || callModel,
      onEvent: emit,
      signal,
      images,
      maxTokens: effectiveMaxTokens,
      reasoningEffort,
      contextTokens: promptContextTokens,
      maxSteps,
      skillsCatalog,
      skillBodies,
      profileBlock,
      summarizeOlder: summarizeWithLocal,
      eventLog,
      extraTools: extraToolDefs,
      homeDir,
      weakModel,
      requiresNamedSource: Boolean(handoff && handoff.needsNamedSource),
    });
    if (rescueTurn.aborted) {
      return finishTurn({
        ...rescueTurn,
        toolResults: [...(current.toolResults || []), ...(rescueTurn.toolResults || [])],
        toolHistory: [...(current.toolHistory || []), ...(rescueTurn.toolHistory || [])],
      });
    }
    escalations += 1;
    passToolResults = rescueTurn.toolResults || [];
    current = {
      ...rescueTurn,
      toolResults: [...(current.toolResults || []), ...(rescueTurn.toolResults || [])],
      toolHistory: [...(current.toolHistory || []), ...(rescueTurn.toolHistory || [])],
      escalated: true,
    };
    tier1 = current;
    const rescueEdited = editedFilesOf(rescueTurn.toolResults);
    editedFiles = editedFilesOf(current.toolResults);
    if (rescueEdited.length > 0) {
      criticRes = await reviewEdits({
        userText: effectiveUserText,
        projectDir,
        editedFiles,
        isVerified: Boolean(rescueTurn.isVerified),
        callLocal: localHelper,
      });
      criticRejections = criticRes.ok ? 0 : criticRejections + 1;
    }
  }

  if ((tier1?.toolResults || []).some((t) => t && t.name === "memory_write")) {
    ctx._memTurns = 0;
    if (ctx.memTurns && typeof ctx.memTurns.set === "function") { try { ctx.memTurns.set(sessionId, 0); } catch { /* ignore */ } }
  }
  // Never end a turn in total silence: if the model returned nothing visible, surface a clear
  // message so the user can retry instead of staring at an empty bubble.
  if (!String(tier1?.text || "").trim()) {
    const hasTools = Array.isArray(tier1?.toolResults) && tier1.toolResults.length > 0;
    const msg = hasTools
      ? "The model ran tools but returned no final summary. Please retry or ask 'continue'."
      : "The model returned an empty reply. Please retry, or check that the selected model (Coder/Chat) is reachable.";
    tier1 = { ...(tier1 || {}), text: msg };
    emit({ error: msg });
  }
  emit({ done: true });
  const finalResult = { ...tier1, tier: activeTier };
  if (fallbackFrom) finalResult.fallbackFrom = fallbackFrom;
  if (backgroundCorrection) finalResult.backgroundCorrection = backgroundCorrection;
  return finishTurn(finalResult);
}

module.exports = { runTurn };
