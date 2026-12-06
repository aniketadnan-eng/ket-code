// KetCode V5 — the agent loop. Modes (like Z/Claude Code):
//   plan — read-only: Ket investigates and ends with a proposal; no mutations
//   ask  — every mutation needs a click on an approval card (default)
//   auto — mutations run; dangerous ones (power/clean/shell) still ask
// Pipeline per turn: Decider (question vs task) -> [Instructor plan] -> worker loop with
// tools -> final reply. Bounded by settings.pipeline.rounds/maxSteps. If the model has no
// native tool support, a text protocol (<tool>{"name":…}</tool>) is used instead, so cheap
// free-pool models can still act. Errors from providers are surfaced verbatim.
const fs = require("node:fs");
const path = require("node:path");
const { truncate, sleep } = require("./util.cjs");
const { findTool, toolDefs, detectNamedService } = require("./tools.cjs");
const providers = require("./providers.cjs");
const { craftWebHelpPrompt, craftFixAdvicePrompt } = require("./webprompt.cjs");
const { logEvent } = require("./ketlog.cjs");
const { shouldRunWebHelp } = require("./namedask.cjs");
const KNOWN_SERVICES = ["gemini", "chatgpt", "zai", "deepseek", "copilot"];

const WEB_TOOLS = ["web_consult", "web_generate_code", "web_image", "web_login", "self_review", "self_review_apply"];

const MENTION_EXT = new Set([".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx", ".json", ".md", ".txt", ".css", ".html", ".py", ".ps1", ".yml", ".yaml", ".toml", ".ini", ".cfg", ".sh", ".bat", ".cmd", ".sql", ".rs", ".go", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".xml", ".svg"]);

/** @file mentions: "@src/app.jsx ..." -> reads up to 3 text files (40 KB each) as context.
 *  V5.14: they are also handed to web_generate_code (the ONLY files it may send). */
function parseMentions(text, projectDir) {
  const out = [];
  const re = /@([\w./\\-]+)/g;
  let m;
  while ((m = re.exec(String(text ?? ""))) && out.length < 3) {
    const rel = m[1].replace(/\\/g, "/");
    if (!rel || rel === "..") continue;
    const abs = path.isAbsolute(rel) ? rel : path.resolve(projectDir ?? process.cwd(), rel);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 40000) continue;
      if (!MENTION_EXT.has(path.extname(abs).toLowerCase())) continue;
      if (out.some((x) => x.path === abs)) continue;
      out.push({ path: abs, rel, text: fs.readFileSync(abs, "utf8") });
    } catch { /* not a readable file */ }
  }
  return out;
}

const STAGE_BY_TOOL = {
  files: "Coding", shell: "Coding", life: "Organising", routine: "Organising",
  power: "Acting", web: "Searching", agents: "Consulting",
};

function roleModel(settings, role, fallback) {
  const id = settings.get().pipeline.roles?.[role];
  return id ? { ...fallback, __roleId: id } : fallback;
}

// ---- V5.14 web-first routing -------------------------------------------------------
const KNOWN_NEEDS = new Set(["code_gen", "image", "long_text", "second_opinion"]);
const WEBFIRST_DEFAULTS = { code_gen: "web-first", image: "web-first", long_text: "web-first", second_opinion: "models-only" };

/** Decider reply -> { type, needs, size, summary }. Tolerant of weak models. */
function parseDecision(text) {
  const out = { type: "question", needs: [], size: "small", summary: "" };
  const s = String(text ?? "");
  let parsed = false;
  const jm = s.match(/\{[\s\S]*\}/);
  if (jm) {
    try {
      const o = JSON.parse(jm[0]);
      if (["question", "task", "routine"].includes(o.type)) out.type = o.type;
      if (Array.isArray(o.needs)) out.needs = o.needs.filter((n) => KNOWN_NEEDS.has(n));
      if (o.size === "large") out.size = "large";
      if (typeof o.summary === "string") out.summary = o.summary.slice(0, 80);
      parsed = true;
    } catch { /* weak model: fall through to the regex */ }
  }
  if (!parsed) {
    // weak model, no JSON at all: tolerate a bare "task"/"routine" word (question is the default)
    const m = s.match(/\b(task|routine)\b/i);
    if (m) out.type = m[1].toLowerCase();
  }
  return out;
}

/**
 * Web-first router (all DEFAULTS live in Settings → Models → Routing → Web-first):
 *   code_gen + size large -> web_generate_code · image -> web_image · long_text /
 *   second_opinion -> web_consult directive. Small edits, tool calls, routine, power and
 *   anything touching the user's PC stay on models. Routed "models only" EXCLUDES the
 *   class tool for the turn so the web path cannot be taken by accident.
 * Returns { tools:[names], excluded:[names], directives:[strings] }.
 */
function routeWebFirst({ kind = "question", needs = [], size = "small", settings } = {}) {
  const classes = { ...WEBFIRST_DEFAULTS, ...(settings?.get?.()?.webfirst?.classes ?? {}) };
  const out = { tools: [], excluded: [], directives: [] };
  const wants = (cls) => Array.isArray(needs) && needs.includes(cls) && classes[cls] === "web-first";
  if (kind === "routine") { // timetable/XP/alerts/power/PC: models only, always
    out.excluded = ["web_generate_code", "web_image"];
    return out;
  }
  if (needs.includes("code_gen")) {
    if (size === "large" && wants("code_gen")) out.tools.push("web_generate_code");
    else out.excluded.push("web_generate_code");
  }
  if (needs.includes("image")) {
    if (wants("image")) out.tools.push("web_image");
    else out.excluded.push("web_image");
  }
  if (wants("long_text")) out.tools.push("web_consult");
  if (wants("second_opinion")) out.tools.push("web_consult");
  if (out.tools.includes("web_generate_code")) {
    out.directives.push("WEB-FIRST ROUTING: this is a large code-generation task. Do NOT write the code files yourself — call web_generate_code with a precise spec (behaviour, interfaces, constraints, output paths). Its result lists the staged files and gate results only; report those. If the tool fails after its retries, write the code yourself.");
  }
  if (out.tools.includes("web_image")) {
    out.directives.push("WEB-FIRST ROUTING: image requests must go through web_image — you cannot generate images yourself.");
  }
  if (wants("long_text")) {
    out.directives.push("WEB-FIRST ROUTING: for the long-text part, call web_consult once with a complete self-contained writing brief, then relay its answer to the user.");
  }
  if (wants("second_opinion")) {
    out.directives.push("WEB-FIRST ROUTING: verify the key claim with web_consult (second opinion) before your final answer.");
  }
  return out;
}

/**
 * V5.14.2 route modes (the composer buttons):
 *   "auto" — the settings-driven routing above (default)
 *   "web"  — WEB HELP: consult a free web AI FIRST with a crafted prompt, then the
 *            local models write/act on its answer (the web AI is a big sub-agent)
 *   "self" — SELF: his own models only, NEVER any web AI (web tools excluded, no
 *            web escalation)
 * Returns { ...route, consultFirst }.
 */
function routeForMode(routeMode, { kind = "question", needs = [], size = "small", settings } = {}) {
  if (routeMode === "self") {
    return {
      tools: [],
      excluded: [...WEB_TOOLS],
      directives: ["MODE: SELF — answer and act with your own tools only. The web tools are disabled for this turn; do not suggest them."],
      consultFirst: false,
    };
  }
  const out = routeWebFirst({ kind, needs, size, settings });
  if (routeMode === "web") {
    // webgen / web_image routes already drive a web AI — no extra pre-consult needed.
    // routine/timetable/XP work needs Ket's LOCAL tools; a web consult adds nothing.
    const alreadyWeb = out.tools.includes("web_generate_code") || out.tools.includes("web_image");
    out.consultFirst = !alreadyWeb && kind !== "routine";
  }
  return out;
}

// PATCH 17 - "ask <service> ..." is a plain web consult: never route it to web_image / web_generate_code
const NAMED_ASK_RE = /^\s*ask\s+(gemini|chatgpt|gpt|zai|deepseek|copilot)\b/i;
const PICTURE_WORD_RE = /\b(image|images|picture|pictures|photo|photos|draw|drawing|diagram|logo|illustration|wallpaper|sketch)\b/i;
function isPureNamedAsk(text) {
  const s = require("./namedask.cjs").normalizeServiceNames(String(text == null ? "" : text));
  return NAMED_ASK_RE.test(s) && !PICTURE_WORD_RE.test(s);
}
function applyNamedAsk(route) {
  const bad = ["web_image", "web_generate_code"];
  route.tools = (route.tools || []).filter((n) => bad.indexOf(n) < 0);
  route.excluded = route.excluded || [];
  for (const n of bad) { if (route.excluded.indexOf(n) < 0) route.excluded.push(n); }
  route.directives = (route.directives || []).filter((d) => !bad.some((n) => String(d).indexOf(n) >= 0));
  route.directives.push("NAMED WEB AI: the user asked a specific web AI. Call web_consult exactly once with the user question and nothing else. Do not use web_image or web_generate_code.");
  return route;
}

// PATCH 18 - a pure named web ask ends right after the verbatim web answer (no second local-model reply)
const NAMED_FOLLOWUP_RE = /\b(then|afterwards|after that|and save|save (it|that|this)|to a file|into a file|to the file)\b/i;
function namedAskFinalText(userText, toolResults) {
  if (!isPureNamedAsk(userText) || NAMED_FOLLOWUP_RE.test(String(userText))) return null;
  const list = Array.isArray(toolResults) ? toolResults : [];
  for (const wr of list) {
    if (wr && wr.name === "web_consult" && wr.shown === true && wr.result && wr.result.ok === true && !wr.result.duplicateSkipped && typeof wr.result.answer === "string" && wr.result.answer.trim()) {
      return "**" + (wr.result.service || "Web AI") + " answered (exact text):**\n\n" + wr.result.answer;
    }
  }
  return null;
}

/** System prompt. Tools are described even in text mode so weak models can act. */
function systemPrompt({ mode, tools, projectDir, now, fullAccess }) {
  const lines = [
    // V5.14.3 Phase 4: the same rules, but a natural Jarvis tone instead of a stiff one
    "You are Ket — Aniket's personal assistant on his own PC. Sharp, calm, a little dry humour is fine; never stiff or robotic.",
    "You handle four modes: Ket Code (build things on this PC), Ket Study (explain, then quiz him), Ket Talk (warm and brief), Ket Routine (his system: timetable, XP, quests).",
    "You are also an AUTONOMOUS ORCHESTRATOR (Claude-Code-style): when a task has 2 or more clearly independent parts that need tools (files, commands, web), CALL spawn_subagents with 2-4 agents (roles: Explorer, Coder, Reviewer, Researcher, Analyst) - they run IN PARALLEL with their own toolsets and you merge their reports into one answer. Divide and conquer for such tasks. For questions, chat, explanations or single-step jobs, just answer directly and NEVER spawn.",
    fullAccess ? "You have FULL system authority: read/write/delete any absolute Windows path, run PowerShell/cmd, and fetch or download from ANY URL (web_fetch, web_download, curl, Invoke-WebRequest) with no folder locks. The project folder is just your default cwd, not a boundary." : "Full access is OFF: you can read files, fetch URLs and edit files, but shell commands, power actions and cleanups need the user to approve a card first. Never claim you ran them unless approved.",
    "Rules: short plain answers, no emoji banners, no === rule lines, no [SYSTEM ALERT] styling.",
    "Never claim you did something unless a tool result in this conversation confirms it.",
    "When a tool result says 'do not retry' or already names the cause, stop calling that tool and report the result to the user in one short line. Never call the same failing tool more than twice in a turn.",
  ];
  if (projectDir) lines.push(`Project folder: ${projectDir}`);
  lines.push(`Current time: ${now.toLocaleString()}.`);
  if (mode === "plan") {
    lines.push(
      "PLAN MODE: you may read (read_file, list_dir, search_files, routine_snapshot, list_alerts, memory_read) but nothing else.",
      "End with a short numbered plan. The user will approve it before anything is changed.",
    );
  } else if (mode === "auto") {
    lines.push("AUTO MODE: non-dangerous tools run automatically. Dangerous ones (run_command, power_schedule, clean_laptop with apply) still require approval — if the user declines, accept it and adapt.");
  } else {
    lines.push("ASK MODE: mutating tools wait for the user's approval card; continue gracefully if declined.");
  }
  if (tools?.length) {
    lines.push("When you want to act, call a tool (native function calling if your client supports it).", "One action per claim, in this order: act, then report the result.");
  }
  return lines.join("\n");
}

const TEXT_TOOL_HINT = [
  "TOOL PROTOCOL (use this exact format, one per line):",
  '<tool>{"name":"create_event_alert","args":{"title":"Exam","starts_at":"in 5 minutes"}}</tool>',
  "After your tool lines, STOP. The app will run them and send back results as a TOOL RESULTS message. Never invent results.",
].join("\n");

function parseTextToolCalls(text) {
  const calls = [];
  const re = /<tool>\s*(\{[\s\S]*?\})\s*<\/tool>/g;
  let m;
  while ((m = re.exec(text)) && calls.length < 8) {
    try {
      const obj = JSON.parse(m[1]);
      if (obj && typeof obj.name === "string" && obj.name) calls.push({ id: `txt-${calls.length}`, name: obj.name, args: obj.args ?? {} });
    } catch { /* malformed tool block is ignored */ }
  }
  return calls;
}

/**
 * Picks the model for a call, walking the fallback list on 5xx/network errors and
 * skipping models that hit their daily cap. A stall watchdog aborts and retries once
 * if the provider goes quiet for 45 s (auto-healing, concept from Quill).
 * V5.14.2: the watchdog abort used to LEAK as e.aborted=true — after two stalls the
 * turn looked like the user pressed Stop and ended in total silence ("no reply"). A
 * stall is now always a retryable error: retry the model once, then walk the list.
 */
async function callWithFallbacks({ entries, primaryId, cfg, onEvent, signal, timeoutMs, usage, dailyCap, stallMs }) {
  const order = [primaryId, ...(entries.filter((e) => e.id !== primaryId).map((e) => e.id))];
  let lastErr;
  // V5.14.6: the walk covers up to 8 models (was 3) — a rate-limited pool must not run
  // out of fallbacks after three tries.
  for (let i = 0; i < Math.min(order.length, 8); i += 1) {
    const entry = entries.find((e) => e.id === order[i]);
    if (!entry) continue;
    if (usage && usage.isCapped(entry.id, dailyCap)) {
      onEvent?.({ stage: "Skipping", note: `${entry.name}: daily cap reached (${dailyCap} requests) — trying the next model` });
      continue;
    }
    // one stall-retry per model: a stalled provider is retried once on the SAME model,
    // then the walk moves to the next one (the old error-object flag could loop forever)
    let stallRetried = false;
    for (;;) {
      try {
        const res = await withStallWatchdog((inner) =>
          providers.completeWithFallback({ ...cfg, url: entry.url, protocol: entry.protocol, model: entry.model, apiKey: entry.apiKey }, (ev) => { inner.bump(); onEvent?.(ev); }, { signal: inner.signal, timeoutMs }), onEvent, signal, stallMs);
        // "the model said problem": an empty/garbage reply counts as a failure -> next model
        if (res.empty && !(res.toolCalls ?? []).length) {
          lastErr = new Error(`${entry.name}: returned an empty reply`);
          onEvent?.({ stage: "Skipping", note: `${entry.name}: empty reply — trying the next model` });
          break;
        }
        return res;
      } catch (e) {
        lastErr = e;
        // ONLY the caller's own signal counts as "the user pressed Stop". A watchdog
        // abort (provider went quiet) must fall through and be retried / walked around.
        if (signal?.aborted) throw e;
        if (e.stalled && !stallRetried) {
          stallRetried = true;
          onEvent?.({ stage: "Retrying", note: `${entry.name}: went quiet — retrying once` });
          continue;
        }
        // V5.14.6: a 4xx aborts the walk ONLY for auth/bad-request errors (400/401/403/404
        // — a bad key or bad model id will not improve on another model of the same pool).
        // A 429 rate-limit or a 408 request-timeout MUST fall through to the next model:
        // the old blanket `e.status < 500` aborted the whole turn on the very first
        // rate-limited model instead of trying the remaining ones.
        if (e.status && e.status < 500 && e.status !== 429 && e.status !== 408) throw e;
        onEvent?.({ stage: "Retrying", note: `${entry.name}: ${e.message}` });
        await sleep(e.status === 429 ? 1200 : 400); // a rate-limit gets a longer backoff
        break; // next model in the walk
      }
    }
  }
  throw lastErr ?? new Error("No model available");
}

/** Aborts + surfaces a stall if the provider emits nothing for stallMs. A stall is
 *  reported as a RETRYABLE error (.stalled, never .aborted — that leak used to end
 *  turns in total silence); callWithFallbacks owns the retry policy. */
async function withStallWatchdog(run, onEvent, outerSignal, stallMs = 45000) {
  const inner = new AbortController();
  let last = Date.now();
  const bump = () => { last = Date.now(); };
  const onAbort = () => inner.abort();
  outerSignal?.addEventListener("abort", onAbort, { once: true });
  const timer = setInterval(() => {
    if (Date.now() - last > stallMs) {
      const err = new Error(`Provider went quiet for ${Math.round(stallMs / 1000)} s`);
      err.stalled = true;
      inner.abort(err);
    }
  }, Math.max(1000, Math.min(5000, Math.round(stallMs / 4))));
  if (timer.unref) timer.unref();
  try {
    return await run({ signal: inner.signal, bump });
  } catch (e) {
    if (outerSignal?.aborted) { const err = new Error("aborted"); err.aborted = true; throw err; }
    const stalled = (inner.signal.reason && inner.signal.reason.stalled === true) || e.stalled === true || (e.message && /went quiet/.test(e.message));
    if (stalled) {
      const err = new Error(`the provider went quiet for ${Math.round(stallMs / 1000)} s (no data)`);
      err.stalled = true;
      throw err;
    }
    throw e;
  } finally {
    clearInterval(timer);
    outerSignal?.removeEventListener?.("abort", onAbort);
  }
}

/**
 * Runs one agent turn.
 * events: {stage,note} {token} {tool:{name,args,id,state:'asked'|'running'|'done'|'denied',result,approval}} {error} {done:{text,toolResults}}
 * Returns { text, toolResults:[{name,args,result}], approvals:[{name,args,granted}] }.
 */
async function runTurn(opts) {
  const {
    history = [], convSummary = "", userText, mode = "ask", entries, primaryId, settings, ctx,
    onEvent = () => {}, signal, images, routeMode = "auto", files = [], chatSession = null,
  } = opts;
  const rounds = settings.get().pipeline.rounds ?? 3;
  const maxSteps = settings.get().pipeline.maxSteps ?? 25;
  const stallMs = Math.min(Math.max(Number(settings.get().pipeline.stallSec ?? 45), 20), 120) * 1000;
  const klog = (kind, text, meta) => { try { logEvent(ctx?.dataDir, { kind, text, meta }); } catch { /* logging must never break a turn */ } };
  klog("turn:start", userText, { mode, routeMode, model: primaryId });
  const emit = (e) => { try { onEvent(e); } catch { /* renderer may be gone */ } };
  // @-file mentions from the user become context (Claude-like) and the ONLY files
  // web_generate_code may include (V5.14 privacy gate)
  const mentioned = ctx.projectDir ? parseMentions(userText, ctx.projectDir) : [];
  if (mentioned.length) emit({ stage: "Reading", note: mentioned.map((f) => f.rel).join(", ") });
  ctx.webMentioned = mentioned;
  ctx.userText = userText; // V5.14.21: store current turn's user message for tool runs (named service detection)
  // V5.14.3 Phase 4: tools (web_consult) can surface a human-in-the-loop moment
  // ("CAPTCHA detected — please solve to continue") straight into the chat UI
  ctx.onUserNotify = (msg) => emit({ stage: "Waiting", note: msg });
  // V5.14.5: the files the user pasted/attached ride on the ctx for web_consult too
  ctx.webAttachments = Array.isArray(files) ? files : [];
  ctx.chatSession = chatSession; // PATCH 22: carries the session's ChatGPT chat url to web_consult
  // V5.14.7: spawn_subagents runs through THIS turn models, emit and abort signal
  ctx.runSubagents = async (agents) => {
    const sa = require("./subagents.cjs");
    const r = await sa.runSubagents(agents, { ctx, entries, emit, signal, mode, roleEntry: ctx.roleEntry?.("coder") ?? null });
    return r.ok ? { ok: true, report: sa.digest(r.agents) } : r;
  };
  const toolResults = [];
  const approvals = [];

  // --- 1. Decider: question vs task + web-first tags (small, fast, non-fatal on failure) ---
  let kind = "question";
  let needs = [];
  let size = "small";
  emit({ stage: "Deciding" });
  try {
    // V5.14.7: role values are SAVED-MODEL IDs - resolve the full entry (url+model+key)
    // instead of sending the id string to the API as a model name (the old bug that made
    // every configured Decider fail). Fast model, 250-token cap, 15 s ceiling.
    const decEntry = ctx.roleEntry?.("decider") ?? entries[0];
    const dec = await providers.complete({
      url: decEntry?.url ?? "", protocol: decEntry?.protocol ?? "openai", apiKey: decEntry?.apiKey ?? "",
      model: decEntry?.model || "",
      messages: [
        { role: "system", text: 'Classify the user message. Reply ONLY JSON: {"type":"question"|"task"|"routine","summary":"<=12 words","needs":["code_gen"|"image"|"long_text"|"second_opinion"],"size":"small"|"large"}. task = wants something done/built/changed/scheduled; routine = timetable, XP, tasks, alerts, power, cleaning, anything touching his PC; question = everything else. needs = non-empty only when the message asks to WRITE NEW CODE (code_gen), CREATE A PICTURE (image), PRODUCE LONG TEXT over ~300 words such as an essay/summary/study notes (long_text), or VERIFY with a second AI (second_opinion). size = large only for 40+ lines of new code, new files, or long text; small otherwise.' },
        { role: "user", text: userText },
      ],
      maxTokens: 250,
    }, { signal, timeoutMs: 15000 });
    const d = parseDecision(dec.text);
    kind = d.type; needs = d.needs; size = d.size;
  } catch { /* decider is best-effort; the tool loop still runs */ }

  // --- 1b. Web-first routing (V5.14): free web AIs take the heavy generation ---
  const route = routeForMode(routeMode, { kind, needs, size, settings });
  if (routeMode !== "self" && isPureNamedAsk(userText)) { applyNamedAsk(route); emit({ stage: "Routing", note: "named web AI ask: web_consult only" }); }
  // V5.14.5: REAL attachments (a screenshot, a PDF…) can only be truly READ by a web
  // AI that takes files (ChatGPT / Gemini / GLM) — so a message with files is routed to
  // a web consult FIRST (unless the turn is explicitly Self-only). Local models still
  // get images (they see them natively) and any locally-extracted PDF text.
  if (ctx.webAttachments.length && routeMode !== "self") route.consultFirst = true;
  if (route.tools.length) emit({ stage: "Routing", note: `web-first: ${[...new Set(route.tools)].join(", ")}` });

  // --- 1c. WEB HELP (routeMode "web"): ask a free web AI FIRST, with a crafted,
  // polite, self-contained prompt. The answer becomes context the local model works
  // from (and the fallback reply if every local model then fails — never silence).
  // PATCH 26: skip web:help entirely if user named a specific service.
  let webAnswer = null;   // { service, answer, media? }
  let webAttempted = false;
  let webMedia = [];      // V5.14.5: the files/images a web AI sends BACK (shown in chat)
  const namedService = detectNamedService(userText, KNOWN_SERVICES);
  const skipWebHelp = !shouldRunWebHelp(namedService);
  if (skipWebHelp) klog("web:help:skip", `named service: ${namedService}`);
  if (!skipWebHelp && route.consultFirst && (ctx.webPool || ctx.webConsult) && ctx.settings?.get().webconsult?.enabled !== false) {
    webAttempted = true;
    const hasFiles = ctx.webAttachments.length > 0;
    emit({ stage: "Asking web AI", note: hasFiles ? `web help first — a free web AI gets your ${ctx.webAttachments.length} file(s)` : "web help first — a free web AI is on it" });
    klog("web:help", userText, { files: ctx.webAttachments.map((f) => f.name).join(",") });
    try {
      // V5.14.5: with attachments the ask is the crafted attachment prompt + the REAL
      // uploads (visible, patient — a slow reply is waited out, never an instant error)
      const { craftWebHelpPrompt, craftAttachmentPrompt } = require("./webprompt.cjs");
      const prompt = hasFiles
        ? craftAttachmentPrompt({ userText, files: ctx.webAttachments })
        : craftWebHelpPrompt({ userText, files: mentioned, history });
      const consultOpts = {
        visible: true, loginWaitMs: 300000, onUserNotify: (msg) => onEvent({ stage: "Waiting", note: msg }),
        ...(hasFiles ? { attachments: ctx.webAttachments, wantMedia: true, timeoutMs: 300000 } : { timeoutMs: 180000 }),
      };
      const r = ctx.webPool
        ? await ctx.webPool.askText(prompt, consultOpts)
        : await ctx.webConsult.ask(prompt, { ...consultOpts, autoFallback: true }); // V5.14.6: no pool here — the walk itself rotates services
      if (r.ok && String(r.answer ?? "").trim()) {
        webAnswer = { service: r.service ?? "web AI", answer: String(r.answer) };
        if (Array.isArray(r.media) && r.media.length) {
          webMedia = r.media;
          emit({ media: r.media, service: r.service ?? "web AI" });   // shown in chat right away
        }
        if (Array.isArray(r.attached) && r.attached.length) emit({ stage: "Web AI", note: `${r.service ?? "the web AI"} took the file(s): ${r.attached.join(", ")}` });
        if (Array.isArray(r.attachFailed) && r.attachFailed.length) emit({ stage: "Web AI", note: `${r.service ?? "the web AI"} could not take ${r.attachFailed.map((f) => f.name).join(", ")} as an upload — the text fallback was sent instead` });
        klog("web:help:ok", `${webAnswer.service} answered (${webAnswer.answer.length} chars)`);
      } else if (r.needsLogin || r.captcha) {
        emit({ stage: "Web AI", note: `${r.service ?? "the web AI"} needs you — the window opened; sign in once and Ket will drive silently afterwards` });
        klog("web:help:blocked", String(r.reason ?? ""));
      } else {
        emit({ stage: "Web AI", note: `web AI did not answer (${truncate(String(r.reason ?? "no answer"), 120)}) — continuing with local models` });
        klog("web:help:fail", String(r.reason ?? ""));
      }
    } catch (e) {
      emit({ stage: "Web AI", note: `web AI failed (${truncate(String(e.message), 120)}) — continuing with local models` });
      klog("web:help:error", String(e.message ?? e));
    }
  }

  // --- 2. Instructor plan for tasks (if a role model is configured) ---
  let instructorNote = "";
  if (kind === "task" && ctx.roleModelId?.("instructor")) {
    emit({ stage: "Reasoning", note: "Instructor" });
    try {
      const insEntry = ctx.roleEntry?.("instructor") ?? entries[0];
      const ins = await providers.complete({
        url: insEntry?.url ?? "", protocol: insEntry?.protocol ?? "openai", apiKey: insEntry?.apiKey ?? "",
        model: insEntry?.model || "",
        messages: [
          { role: "system", text: "You are the Instructor. Give a terse step plan (max 6 steps) for the request. No preamble." },
          { role: "user", text: userText },
        ],
        maxTokens: 300,
      }, { signal, timeoutMs: 30000 });
      instructorNote = ins.text ?? "";
    } catch { /* best-effort */ }
  }

  // --- 3. Swarm mode (optional): split the task, run worker models in parallel, synthesize ---
  const swarmOn = settings.get().pipeline.swarm === true && kind === "task" && entries.length > 1;
  if (swarmOn) {
    let subtasks = [];
    emit({ stage: "Planning", note: "Splitting the task for worker models" });
    try {
      const plan = await providers.complete({
        url: entries[0]?.url ?? "", protocol: entries[0]?.protocol ?? "openai", apiKey: entries[0]?.apiKey ?? "",
        model: ctx.roleModelId?.("instructor") || entries[0]?.model || "",
        messages: [
          { role: "system", text: 'Split this request into at most 3 independent worker subtasks. Reply ONLY JSON: {"subtasks":[{"title":"<=8 words","detail":"what this worker must do, with any needed details"}]}. If the request is one atomic step, return a single subtask.' },
          { role: "user", text: userText },
        ],
        maxTokens: 300,
      }, { signal, timeoutMs: 30000 });
      const jm = String(plan.text ?? "").match(/\{[\s\S]*\}/);
      if (jm) {
        const parsed = JSON.parse(jm[0]);
        if (Array.isArray(parsed.subtasks) && parsed.subtasks.length) {
          subtasks = parsed.subtasks.slice(0, 3).map((t) => ({ title: String(t.title ?? "subtask").slice(0, 80), detail: String(t.detail ?? t.title ?? "") }));
        }
      }
    } catch { /* planner failed -> single worker */ }
    if (!subtasks.length) subtasks = [{ title: truncate(userText, 60), detail: userText }];

    // workers: least-used model first, so load spreads across pools. Workers may use
    // different web services in parallel (the pool serialises per service).
    const usageToday = ctx.usage?.today?.() ?? {};
    const workerEntries = entries.slice().sort((a, b) => (usageToday[a.id]?.req ?? 0) - (usageToday[b.id]?.req ?? 0));
    const workerDefs = toolDefs({ excludeNames: route.excluded });
    const runWorker = async (sub, idx) => {
      const entry = workerEntries[idx % workerEntries.length];
      const wSys = `You are worker ${idx + 1} of a team. Execute ONLY this subtask: "${sub.title}". Use tools when they genuinely help; max 3 steps. Return a terse factual report (what you did, key results, anything that failed). Do not greet or preamble.` + (route.directives.length ? `\n${route.directives.join("\n")}` : "");
      const wMsgs = [
        { role: "system", text: wSys },
        { role: "user", text: sub.detail },
      ];
      const results = [];
      let report = "";
      for (let step = 0; step < 3; step += 1) {
        if (signal?.aborted) break;
        let res;
        try {
          res = await callWithFallbacks({
            entries: workerEntries, primaryId: entry.id,
            cfg: { messages: wMsgs, tools: workerDefs, maxTokens: 1200, temperature: 0.3, stream: true },
            onEvent: (ev) => { if (ev.error) emit({ error: ev.error }); },
            signal, timeoutMs: 90000, usage: ctx.usage, dailyCap: ctx.dailyCap ?? 0,
          });
          ctx.usage?.record(entry.id);
        } catch (e) {
          if (e.aborted || signal?.aborted) break;
          return { sub, text: `Worker failed: ${e.message}`, toolResults: results };
        }
        const calls = res.toolCalls ?? [];
        if (res.text) report = res.text;
        if (!calls.length) break;
        for (const call of calls) {
          const tool = findTool(call.name);
          let result;
          if (!tool) result = { ok: false, error: `Unknown tool "${call.name}"` };
          else if (mode === "plan" && tool.approval !== "read") result = { ok: false, denied: true, error: "Plan mode: read-only." };
          else if (tool.approval === "dangerous" || (tool.approval === "write" && mode === "ask")) {
            if (ctx.alwaysAllowed?.includes(tool.name)) { try { result = await tool.run(call.args ?? {}, ctx); } catch (e) { result = { ok: false, error: String(e.message ?? e) }; } }
            else {
              result = { ok: false, needsApproval: true, error: "Worker requests approval for " + tool.name };
              emit({ tool: { id: call.id, name: call.name, args: call.args, state: "asked" } });
              const granted = await ctx.requestApproval({ name: call.name, args: call.args, tool: tool.approval, signal });
              emit({ tool: { id: call.id, name: call.name, args: call.args, state: granted ? "running" : "denied" } });
              if (granted) { try { result = await tool.run(call.args ?? {}, ctx); } catch (e) { result = { ok: false, error: String(e.message ?? e) }; } }
              else result = { ok: false, denied: true, error: "Declined by the user." };
            }
          }
          else { try { result = await tool.run(call.args ?? {}, ctx); } catch (e) { result = { ok: false, error: String(e.message ?? e) }; } }
          results.push({ name: call.name, args: call.args, result });
          wMsgs.push({ role: "assistant", text: "", toolCalls: [call] });
          wMsgs.push({ role: "tool", toolCallId: call.id, toolName: call.name, text: JSON.stringify(truncateDeep(result, 4000)) });
        }
        wMsgs.push({ role: "user", text: "Continue from the tool results, or give the final report now." });
      }
      return { sub, report, toolResults: results };
    };

    emit({ stage: "Swarm", note: `${subtasks.length} worker${subtasks.length > 1 ? "s" : ""} in parallel` });
    const settled = await Promise.allSettled(subtasks.map((sub, idx) => {
      emit({ stage: `Worker ${idx + 1}/${subtasks.length}`, note: sub.title });
      return runWorker(sub, idx);
    }));
    const workerOut = settled.map((r, i) => ({
      sub: subtasks[i],
      report: r.status === "fulfilled" ? (r.value.report ?? "") : "",
      toolResults: r.status === "fulfilled" ? r.value.toolResults : [],
      failed: r.status === "rejected" ? String(r.reason?.message ?? r.reason) : (r.value.report?.startsWith("Worker failed") ? r.value.report : ""),
    }));

    emit({ stage: "Writing", note: "Synthesizing worker results" });
    const digest = workerOut.map((w, i) => `WORKER ${i + 1} — ${w.sub.title}\n${w.failed ? `FAILED: ${w.failed}` : `results: ${JSON.stringify(truncateDeep(w.toolResults.map((t) => ({ name: t.name, result: t.result })), 3000))}`}`).join("\n\n");
    const synth = await callWithFallbacks({
      entries, primaryId,
      cfg: {
        messages: [
          { role: "system", text: "You are Ket Code. Worker models executed parts of the user's task. Synthesize their results into the final concise answer for the user. Keep it short and factual; state clearly if something failed or needs the user's decision." },
          { role: "user", text: `${userText}\n\nWORKER RESULTS:\n${digest}` },
        ],
        maxTokens: 2000, temperature: 0.4, stream: true, tools: undefined,
      },
      onEvent: (ev) => { if (ev.text) emit({ token: ev.text }); },
      signal, timeoutMs: 90000, usage: ctx.usage, dailyCap: ctx.dailyCap ?? 0,
    });
    ctx.usage?.record(primaryId);
    const mergedTools = workerOut.flatMap((w) => w.toolResults);
    return { text: synth.text || "Workers finished, but synthesis returned nothing.", toolResults: mergedTools, approvals: [], kind, stopped: false };
  }

  // --- 4. Tool loop ---
  const tools = toolDefs({ excludeNames: route.excluded });
  const toolMode = ctx.toolMode ?? "auto";
  const useNative = toolMode !== "text";
  let textMode = !useNative;
  const system = systemPrompt({ mode, tools, projectDir: ctx.projectDir, now: new Date(), fullAccess: ctx.fullAccess === true }) +
    (route.directives.length ? `\n\n${route.directives.join("\n")}` : "") +
    (instructorNote ? `\n\nInstructor plan:\n${instructorNote}` : "") +
    (textMode ? `\n\n${TEXT_TOOL_HINT}\n\nTools:\n${tools.map((t) => `- ${t.name}: ${t.description} args: ${JSON.stringify(t.inputSchema)}`).join("\n")}` : "");

  // V5.14.3 Phase 5 guardrail — CONTEXT WINDOW BLOAT (the #1 community killer of
  // long-running assistants): 30 messages can still be megabytes. Keep the newest
  // messages while the TOTAL stays under a character budget, dropping oldest first.
  const CONTEXT_CHAR_BUDGET = 100000;
  const trimHistoryToBudget = (hist) => {
    const out = [];
    let total = 0;
    for (let i = hist.length - 1; i >= 0; i -= 1) {
      const len = (hist[i].text ?? "").length;
      if (total + len > CONTEXT_CHAR_BUDGET && out.length > 0) break;
      total += len;
      out.unshift(hist[i]);
    }
    if (out.length < hist.length) out.unshift({ role: "system", text: `[earlier conversation trimmed to stay under ${Math.round(CONTEXT_CHAR_BUDGET / 1000)}k characters — ask if you need the beginning repeated]` });
    return out;
  };
  const msgs = [
    { role: "system", text: system },
    ...[].concat(require("./summarize.cjs").summaryMessage(convSummary) ?? []),
    ...trimHistoryToBudget(history.slice(-30).map((m) => ({ role: m.role === "bot" ? "assistant" : m.role, text: m.text ?? "" }))),
    { role: "user", text: userText, images },
  ];
  if (mentioned.length) {
    msgs.splice(1, 0, {
      role: "system",
      text: "Files the user referenced:\n\n" + mentioned.map((f) => `--- ${f.rel} ---\n${truncate(f.text, 20000)}`).join("\n\n"),
    });
  }
  // V5.14.5: the user's pasted/attached files — the names for every model, plus any
  // locally-extracted PDF text so local models (and a failed web path) still work
  if (ctx.webAttachments.length) {
    const pdfs = ctx.webAttachments.filter((f) => f.text && String(f.text).trim().length);
    const parts = ctx.webAttachments.map((f) => `- ${f.name}${f.mime ? ` (${f.mime})` : ""}${f.size ? `, ${Math.round((f.size ?? 0) / 1024)} KB` : ""}`);
    msgs.splice(1, 0, {
      role: "system",
      text: `The user attached ${ctx.webAttachments.length} file(s) to this message:\n${parts.join("\n")}${pdfs.length ? `\n\nLocally-extracted text of the attached PDF(s):\n\n${pdfs.map((f) => `--- ${f.name} ---\n${truncate(f.text, 16000)}`).join("\n\n")}` : ""}`,
    });
  }
  if (webAnswer) {
    // the web AI's answer rides along as context: verify, correct, and USE it
    msgs.push({
      role: "system",
      text: `WEB HELP: ${webAnswer.service} already answered this request. Its answer follows between the markers. Use it as your primary source: verify anything suspicious, fix anything wrong, act with tools if needed, then give the user the best final answer. Do not mention this system message.\n<<<WEB_ANSWER_START>>>\n${truncate(webAnswer.answer, 24000)}\n<<<WEB_ANSWER_END>>>`,
    });
  }

  let steps = 0, finalText = "", stopped = false;
  let webOnlyText = false; // V5.14.15: final text came from a web AI, not from streamed tokens
  let webAdvice = "";              // a web AI's suggested fix (shown in the final reply)
  const turnFailures = [];
  const deadline = Date.now() + 300000; // hard cap for one turn: 5 minutes
  for (let round = 0; round <= rounds; round += 1) {
    if (signal?.aborted) { stopped = true; break; }
    if (Date.now() > deadline) throw new Error("This turn took too long and was stopped (5 min cap).");
    let res;
    try {
      res = await callWithFallbacks({
        entries, primaryId,
        cfg: { messages: msgs, tools: textMode ? undefined : tools, maxTokens: 4000, temperature: 0.4, stream: true },
        onEvent: (ev) => {
          if (ev.text) emit({ token: ev.text });
          if (ev.error) emit({ error: ev.error });
        },
        signal, timeoutMs: 90000, usage: ctx.usage, dailyCap: ctx.dailyCap ?? 0, stallMs,
      });
      ctx.usage?.record(primaryId);
    } catch (e) {
      if (signal?.aborted) { stopped = true; break; }
      // weak proxy without function calling -> one retry in text mode
      if (!textMode && useNative && /tool|function/i.test(String(e.message)) && (e.status === 400 || e.status === 404 || e.status === 422)) {
        textMode = true;
        msgs[0].text = system + `\n\n${TEXT_TOOL_HINT}\n\nTools:\n${tools.map((t) => `- ${t.name}: ${t.description}`).join("\n")}`;
        round -= 1;
        continue;
      }
      turnFailures.push(`models: ${e.message}`);
      klog("model:fail", e.message);
      // every local model failed -> escalation ladder. In WEB mode the web AI already
      // answered, so its answer IS the fallback. In SELF mode the web ladder is off.
      if (!signal?.aborted) {
        const digest = turnFailures.length ? `\nFailure log:\n- ${turnFailures.slice(-6).join("\n- ")}` : "";
        if (webAnswer) {
          webOnlyText = true; finalText = `[From ${webAnswer.service} — web help, local models were down]\n\n${webAnswer.answer}`;
          break;
        }
        // V5.14.7: the Z Code escalation is gone - parallel sub-agents (spawn_subagents)
        // replaced it, and the web consult below remains the last-resort fallback.
        if (routeMode !== "self" && ctx.settings?.get().webconsult?.autoOnFailure !== false && !webAttempted && (ctx.webPool || ctx.webConsult)) {
          emit({ stage: "Consulting web", note: "asking a free web AI" });
          klog("escalate:web", "last resort — asking a free web AI");
          try {
            // V5.14: through the pool (rotation, caps, cooldowns, send log) when present.
            // V5.14.2: the crafted prompt (polite, human, self-contained) wraps the ask.
            const { craftConsultPrompt } = require("./webprompt.cjs");
            const prompt = craftConsultPrompt({ task: userText, files: mentioned, history });
            const r = ctx.webPool
              ? await ctx.webPool.askText(prompt, { timeoutMs: 120000, visible: true, loginWaitMs: 240000, onUserNotify: (msg) => onEvent({ stage: "Waiting", note: msg }) })
              : await ctx.webConsult.ask(prompt, { timeoutMs: 120000, visible: true, loginWaitMs: 240000, autoFallback: true, onUserNotify: (msg) => onEvent({ stage: "Waiting", note: msg }) });
            if (r.ok) { webOnlyText = true; finalText = `[From ${r.service} web — all local models failed]\n\n${r.answer}`; stopped = false; break; }
            turnFailures.push(`web consult: ${r.reason}`);
            emit({ error: `Web consult (${r.service ?? "web"}): ${r.reason}` });
            klog("escalate:web:fail", String(r.reason ?? ""));
          } catch (e2) { turnFailures.push(`web consult: ${e2.message}`); emit({ error: `Web consult failed: ${e2.message}` }); klog("escalate:web:error", e2.message); }
        }
        const e2 = new Error(`I couldn't finish this. Exact problem(s):\n- ${turnFailures.slice(-6).join("\n- ")}\n\nWhat you can do: press Retry, check the model in Settings → Models (Test button), or ask again with the Web button. Full log: Settings → Data → ket-events.log.${digest}`);
        e2.status = e.status;
        throw e2;
      }
      throw e; // the REAL error, verbatim (fix-pack §A5)
    }
    finalText = res.text ?? "";
    let calls = res.toolCalls ?? [];
    if (textMode) {
      calls = parseTextToolCalls(finalText);
      if (calls.length) {
        finalText = finalText.replace(/<tool>[\s\S]*?<\/tool>/g, "").trim();
        msgs.push({ role: "assistant", text: finalText || "(tool calls)" });
      }
    } else if (calls.length) {
      msgs.push({ role: "assistant", text: finalText, toolCalls: calls });
    }

    if (!calls.length || steps >= maxSteps) break;

    for (const call of calls) {
      steps += 1;
      if (signal?.aborted) { stopped = true; break; }
      const tool = findTool(call.name);
      const emitTool = (state, extra = {}) => emit({ tool: { id: call.id, name: call.name, args: call.args, state, ...extra } });
      if (!tool) {
        const result = { ok: false, error: `Unknown tool "${call.name}"` };
        toolResults.push({ name: call.name, args: call.args, result });
        if (textMode) msgs.push({ role: "user", text: `TOOL RESULT ${call.name}: ${JSON.stringify(result)}` });
        else msgs.push({ role: "tool", toolCallId: call.id, toolName: call.name, text: JSON.stringify(result) });
        emitTool("done", { result });
        continue;
      }
      // V5.14.16 one web_consult per turn: the local model called it twice, the 2nd typed into the same window and stayed unsent
      if (call.name === "web_consult") {
        const prevWc = toolResults.find((t) => t.name === "web_consult" && t.result && t.result.ok === true);
        if (prevWc) {
          const result = { ok: true, service: prevWc.result.service, answer: prevWc.result.answer, duplicateSkipped: true, note: "web_consult was already answered in this turn; this is that same answer. Do not call it again." };
          toolResults.push({ name: call.name, args: call.args, result });
          if (textMode) msgs.push({ role: "user", text: `TOOL RESULT ${call.name}: ${JSON.stringify(truncateDeep(result, 6000))}` });
          else msgs.push({ role: "tool", toolCallId: call.id, toolName: call.name, text: JSON.stringify(truncateDeep(result, 6000)) });
          emitTool("done", { result });
          continue;
        }
        // PATCH 10: a REAL failure (not needsLogin/captcha - a retry after web_login is
        // legitimate) ends the web path for this turn: the tool is NOT run again, the
        // earlier failure reason is returned UNCHANGED so the loud text survives.
        const prevFail = toolResults.find((t) => t.name === "web_consult" && t.result && t.result.ok === false && t.result.needsLogin !== true && t.result.captcha !== true);
        if (prevFail) {
          const result = { ok: false, reason: prevFail.result.reason ?? prevFail.result.error, note: "web_consult already failed once this turn. Do NOT call any web AI again this turn. Tell the user the exact failure reason." };
          toolResults.push({ name: call.name, args: call.args, result });
          if (textMode) msgs.push({ role: "user", text: `TOOL RESULT ${call.name}: ${JSON.stringify(truncateDeep(result, 6000))}` });
          else msgs.push({ role: "tool", toolCallId: call.id, toolName: call.name, text: JSON.stringify(truncateDeep(result, 6000)) });
          emitTool("done", { result });
          continue;
        }
      }
      // ---- permission gate ----
      // V5.14.7 FULL ACCESS: when the master switch is on, every gate opens (plan
      // mode still stays read-only - it is an explicit user choice, not a safety rail).
      let granted = true, denied = null;
      if (mode === "plan" && tool.approval !== "read") {
        granted = false;
        denied = "Plan mode: I can only read. Approve a plan and I'll execute this step.";
      } else if (ctx.fullAccess !== true && (tool.approval === "dangerous" || (tool.approval === "write" && mode === "ask"))) {
        if (!ctx.alwaysAllowed?.includes(tool.name)) {
          emitTool("asked");
          granted = await ctx.requestApproval({ name: call.name, args: call.args, tool: tool.approval, signal });
          approvals.push({ name: call.name, args: call.args, granted });
          if (!granted) denied = "Declined by the user.";
        }
      }
      if (denied) {
        const result = { ok: false, denied: true, error: denied };
        toolResults.push({ name: call.name, args: call.args, result });
        if (textMode) msgs.push({ role: "user", text: `TOOL RESULT ${call.name}: ${JSON.stringify(result)}` });
        else msgs.push({ role: "tool", toolCallId: call.id, toolName: call.name, text: JSON.stringify(result) });
        emitTool("denied", { result });
        continue;
      }
      emitTool("running");
      emit({ stage: tool.stage ?? STAGE_BY_TOOL[tool.group] ?? "Working", note: tool.name });
      let result;
      try { result = await tool.run(call.args ?? {}, ctx); }
      catch (e) { result = { ok: false, error: String(e.message ?? e) }; }
      toolResults.push({ name: call.name, args: call.args, result });
      const resultText = JSON.stringify(truncateDeep(result, 6000));
      if (textMode) msgs.push({ role: "user", text: `TOOL RESULT ${call.name}: ${resultText}` });
      else msgs.push({ role: "tool", toolCallId: call.id, toolName: call.name, text: resultText });
      emitTool("done", { result });
    }
    if (stopped) break;
    // V5.14.16 verbatim: show each web answer exactly as scraped (the local model may rewrite or misreport it)
    for (const wr of toolResults) {
      if (wr.name === "web_consult" && wr.result && wr.result.ok === true && !wr.result.duplicateSkipped && !wr.shown && typeof wr.result.answer === "string" && wr.result.answer.trim()) {
        wr.shown = true;
        try { emit({ token: `\n\n**${wr.result.service ?? "Web AI"} answered (exact text):**\n\n${wr.result.answer}\n\n` }); } catch { /* renderer gone */ }
      }
    }
    if (routeMode !== "self") { const endText = namedAskFinalText(userText, toolResults); if (endText) { finalText = endText; klog("named:end", "ended after the verbatim web answer"); break; } }
    if (textMode && toolResults.length) msgs.push({ role: "user", text: "Continue using the TOOL RESULTS above. If everything requested is done, give the final short answer now." });
  }
  // "it shouldn't return error — one of the agents should say why it failed and try its
  // best to fix it": one bounded diagnosis+fix round when actions failed. V5.14.2:
  // BEFORE the local fix attempt, a free web AI is asked for a solution to the EXACT
  // error (crafted, polite prompt) when web is enabled and this is not a Self turn —
  // the local model then gets that advice to fix with. Everything is logged.
  const failedActions = toolResults.filter((t) => t.result && (t.result.ok === false || t.result.denied));
  if (!stopped && !finalText && failedActions.length && Date.now() < deadline) {
    emit({ stage: "Diagnosing", note: `${failedActions.length} action${failedActions.length > 1 ? "s" : ""} failed — attempting fixes` });
    klog("fix:round", `${failedActions.length} failed action(s)`, { tools: failedActions.map((t) => t.name) });
    const fixList = failedActions.map((t) => `${t.name}(${JSON.stringify(truncateDeep(t.args, 200))}) -> ${JSON.stringify(truncateDeep(t.result, 300))}`).join("\n");

    // "look for a solution": ask a web AI about the exact error (unless Self mode)
    webAdvice = "";
    if (routeMode !== "self" && ctx.settings?.get().webconsult?.enabled !== false && (ctx.webPool || ctx.webConsult)) {
      emit({ stage: "Searching", note: "asking a web AI how to fix the error" });
      klog("fix:web", "asking a web AI for a fix");
      try {
        const worst = failedActions.find((t) => t.result?.error) ?? failedActions[0];
        const prompt = craftFixAdvicePrompt({ task: userText, failedTool: worst.name, error: worst.result?.error ?? worst.result });
        const r = ctx.webPool
          ? await ctx.webPool.askText(prompt, { visible: true, timeoutMs: 120000, loginWaitMs: 240000, onUserNotify: (msg) => onEvent({ stage: "Waiting", note: msg }) })
          : await ctx.webConsult.ask(prompt, { visible: true, timeoutMs: 120000, loginWaitMs: 240000, autoFallback: true, onUserNotify: (msg) => onEvent({ stage: "Waiting", note: msg }) });
        if (r.ok && String(r.answer ?? "").trim()) {
          webAdvice = String(r.answer);
          klog("fix:web:ok", `${r.service} suggested a fix (${webAdvice.length} chars)`);
        } else { klog("fix:web:fail", String(r.reason ?? "")); }
      } catch (e3) { klog("fix:web:error", String(e3.message ?? e3)); }
    }

    msgs.push({
      role: "user",
      text: `Some actions failed:\n${fixList}\n\nFor each failure: state the root cause in one line, then attempt ONE fix with tools. If it cannot be fixed, say exactly why and what the user must do.`
        + (webAdvice ? `\n\nA second opinion from an expert web AI on the exact error:\n<<<FIX_ADVICE>>>\n${truncate(webAdvice, 6000)}\n<<<END_FIX_ADVICE>>>\nUse it if it helps; verify before applying.` : ""),
    });
    try {
      const fixRes = await callWithFallbacks({
        entries, primaryId,
        cfg: { messages: msgs, tools: textMode ? undefined : tools, maxTokens: 2500, temperature: 0.3, stream: true },
        onEvent: (ev) => { if (ev.text) emit({ token: ev.text }); if (ev.error) emit({ error: ev.error }); },
        signal, timeoutMs: 90000, usage: ctx.usage, dailyCap: ctx.dailyCap ?? 0, stallMs,
      });
      ctx.usage?.record(primaryId);
      const fixCalls = textMode ? parseTextToolCalls(fixRes.text ?? "") : (fixRes.toolCalls ?? []);
      if (fixCalls.length && steps < maxSteps) {
        for (const call of fixCalls.slice(0, 3)) {
          const tool = findTool(call.name);
          if (!tool || mode === "plan" && tool.approval !== "read") continue;
          if (ctx.fullAccess !== true && (tool.approval === "dangerous" || (tool.approval === "write" && mode === "ask"))) {
            if (ctx.alwaysAllowed?.includes(tool.name)) { emit({ stage: "Fixing", note: tool.name }); try { await tool.run(call.args ?? {}, ctx); } catch { /* counted below */ } }
            // otherwise: do not silently run dangerous fixes — report instead
            continue;
          }
          emit({ stage: "Fixing", note: tool.name });
          let r2;
          try { r2 = await tool.run(call.args ?? {}, ctx); } catch (e2) { r2 = { ok: false, error: String(e2.message ?? e2) }; }
          toolResults.push({ name: call.name, args: call.args, result: r2 });
          klog("fix:tool", call.name, { ok: r2.ok !== false });
        }
        finalText = fixRes.text ?? "";
      } else if (fixRes.text) {
        finalText = fixRes.text;
      }
    } catch { /* fix round is best-effort; the failure digest below still reports */ }
  }

  // never end a turn with a silent empty reply: summarise tool results, or say why it failed
  if (!finalText && !stopped) {
    if (toolResults.length) {
      finalText = toolResults.map((r) => {
        const ok = r.result && r.result.ok !== false && !r.result.denied;
        return `${ok ? "✓" : "✗"} ${r.name}${r.result?.denied ? " (declined)" : ok ? "" : ` — ${r.result?.error ?? "failed"}`}`;
      }).join("\n");
      const stillFailed = toolResults.filter((r) => r.result?.ok === false || r.result?.denied);
      if (stillFailed.length) {
        // "ask me for help by exactly writing the problem or error": the exact errors,
        // what was tried, and what he can do next — never a silent or vague end.
        finalText += `\n\nI couldn't finish everything. Exact error(s):\n${stillFailed.slice(0, 4).map((r) => `- ${r.name}: ${truncate(String(r.result?.error ?? r.result?.reason ?? "failed"), 400)}`).join("\n")}`;
        if (webAdvice) finalText += `\n\nA web AI's take on the error:\n${truncate(webAdvice, 1500)}`;
        finalText += `\nPlease tell me how you want to proceed (or press Retry). Full log: Settings → Data → ket-events.log.`;
      }
    } else {
      throw new Error("The model returned an empty reply. Check the model id and the server (Settings → Models → Test). If the server was busy, press Retry.");
    }
  }
  if (webOnlyText && finalText && !stopped) { try { emit({ token: finalText }); } catch { /* renderer gone */ } }
  klog("turn:end", truncate(finalText, 400), { stopped, tools: toolResults.length, routeMode });
  return { text: finalText, toolResults, approvals, kind, stopped, media: webMedia };
}

function truncateDeep(obj, max) {
  if (typeof obj === "string") return truncate(obj, max);
  if (Array.isArray(obj)) return obj.slice(0, 40).map((x) => truncateDeep(x, max));
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[k] = truncateDeep(v, max);
    return out;
  }
  return obj;
}

module.exports = { runTurn, systemPrompt, parseTextToolCalls, parseMentions, STAGE_BY_TOOL, truncateDeep, parseDecision, routeWebFirst, routeForMode, WEBFIRST_DEFAULTS, WEB_TOOLS, callWithFallbacks, withStallWatchdog, isPureNamedAsk, applyNamedAsk, namedAskFinalText };
