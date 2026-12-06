// KetCode V5 — built-in tools. "A reply may only claim an action if a tool result exists."
// Every tool returns a plain JSON-serialisable result that the UI can render as a
// confirmation card. Approval classes:
//   read      — never asks (plan mode allows these)
//   write     — asks in "ask" mode, auto in "auto", refused in "plan"
//   dangerous — always asks (power actions, cleaning, running commands), even in auto
const fs = require("node:fs");
const path = require("node:path");
const { exec } = require("node:child_process");
const { truncate, readJson, writeJsonAtomic, fmtWhen } = require("./util.cjs");
const power = require("./power.cjs");
const webgen = require("./webgen.cjs");
const { craftConsultPrompt } = require("./webprompt.cjs");

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "release", "build", "__pycache__", ".venv", "venv", ".next", "out"]);
const TEXT_EXT = new Set([".js", ".cjs", ".mjs", ".jsx", ".ts", ".tsx", ".json", ".md", ".txt", ".css", ".html", ".py", ".ps1", ".yml", ".yaml", ".toml", ".ini", ".cfg", ".sh", ".bat", ".cmd", ".sql", ".rs", ".go", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".xml", ".svg"]);

function resolveInProject(projectDir, p) {  // (kept name; used by several tools)
  if (!p) throw new Error("path is required");
  const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(projectDir ?? process.cwd(), p);
  return abs;
}
function assertSafe(abs, { forWrite = false, projectDir } = {}) {
  const home = path.dirname(projectDir ?? "");
  // never touch the app's own data dir or Windows/system areas on write
  if (forWrite) {
    const bad = [process.env.WINDIR ?? "C:\\Windows", path.join(process.env.LOCALAPPDATA ?? "", "Temp")];
    for (const b of bad) {
      if (b && abs.toLowerCase().startsWith(String(b).toLowerCase() + path.sep) && abs.toLowerCase() !== String(b).toLowerCase()) {
        throw new Error(`Refusing to write under ${b}`);
      }
    }
  }
  return abs;
}

class Memory {
  constructor(dir) { this.file = path.join(dir, "memory.json"); this.data = readJson(this.file, {}); }
  write(key, value) {
    this.data[String(key).slice(0, 80)] = { value: String(value).slice(0, 8000), ts: Date.now() };
    writeJsonAtomic(this.file, this.data);
    return { ok: true, key };
  }
  read(key) {
    if (key) return this.data[String(key)]?.value ?? "";
    return Object.entries(this.data).map(([k, v]) => `${k}: ${v.value}`).join("\n");
  }
  keys() { return Object.keys(this.data); }
  delete(key) { delete this.data[String(key)]; writeJsonAtomic(this.file, this.data); }
}

/** Escapes like PowerShell regex-free where used; walks a tree with hard caps. */
function walk(root, { maxFiles = 4000, maxDepth = 12 } = {}) {
  const out = [];
  const step = (dir, depth) => {
    if (out.length >= maxFiles || depth > maxDepth) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!IGNORED_DIRS.has(e.name) && !e.name.startsWith(".")) step(full, depth + 1); continue; }
      if (e.isSymbolicLink()) continue;
      out.push(full);
    }
  };
  step(root, 0);
  return out;
}

// ---- tool definitions ---------------------------------------------------------
// V5.14.21 PATCH 7: helper to detect if the user explicitly named a service in their message.
// Only matches "/\bask\s+(<known ids>)\b/i". If exactly ONE distinct service is found, return it;
// otherwise (none or 2+ distinct) return null. This overrides the model's choice in web_consult.
function detectNamedService(text, knownIds) {
  text = require("./namedask.cjs").normalizeServiceNames(text);
  if (!text || !Array.isArray(knownIds) || knownIds.length === 0) return null;
  const idPattern = knownIds.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp(`\\bask\\s+(${idPattern})\\b`, "gi");
  const matches = [...String(text).matchAll(re)];
  if (matches.length === 0) return null;
  const found = new Set(matches.map((m) => m[1].toLowerCase()));
  return found.size === 1 ? [...found][0] : null;
}

const BUILTIN_TOOLS = [
  {
    name: "open_app", approval: "write", group: "files", stage: "Opening",
    description: "Open a file, folder, website or an application on the user's PC with its default handler (browser for URLs, the default app for files, the app itself for executables). Use it when the user asks to open/run/launch/show something. For shell work that needs the command output, use run_command instead.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Absolute or project-relative file/folder path, http(s) URL, or the name/path of an app to launch" },
        args: { type: "array", items: { type: "string" }, description: "Optional command-line arguments when launching an app" },
      },
      required: ["target"],
    },
    async run({ target, args }, ctx) {
      return openTarget(target, { args, projectDir: ctx.projectDir });
    },
  },
  {
    name: "read_file", approval: "read", group: "files",
    description: "Read a text file (UTF-8). Path may be relative to the project or absolute.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "File path" } }, required: ["path"] },
    async run({ path: p }, ctx) {
      const abs = resolveInProject(ctx.projectDir, p);
      const st = fs.statSync(abs);
      if (st.size > 2_000_000) return { ok: false, error: `File too large (${Math.round(st.size / 1e6)} MB). Read it in pieces with run_command.` };
      const text = fs.readFileSync(abs, "utf8");
      return { ok: true, path: abs, lines: text.split("\n").length, text: truncate(text, 60000) };
    },
  },
  {
    name: "list_dir", approval: "read", group: "files",
    description: "List a directory's entries with sizes.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "Directory (default: project root)" } } },
    async run({ path: p }, ctx) {
      const abs = resolveInProject(ctx.projectDir, p ?? ".");
      const rows = fs.readdirSync(abs, { withFileTypes: true }).slice(0, 500).map((e) => {
        let size = null;
        try { size = e.isFile() ? fs.statSync(path.join(abs, e.name)).size : null; } catch { /* racing file */ }
        return { name: e.name, dir: e.isDirectory(), size };
      });
      return { ok: true, path: abs, entries: rows };
    },
  },
  {
    name: "search_files", approval: "read", group: "files",
    description: "Search file contents (case-insensitive substring or /regex/) in the project. Skips node_modules/.git/dist.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, path: { type: "string", description: "Subdirectory to search (default: project root)" }, regex: { type: "boolean" } }, required: ["query"] },
    async run({ query, path: p, regex }, ctx) {
      const root = resolveInProject(ctx.projectDir, p ?? ".");
      let matcher;
      if (regex) matcher = new RegExp(query, "i");
      const q = query.toLowerCase();
      const hits = [];
      for (const f of walk(root)) {
        if (!TEXT_EXT.has(path.extname(f).toLowerCase())) continue;
        let text;
        try { if (fs.statSync(f).size > 1_000_000) continue; text = fs.readFileSync(f, "utf8"); } catch { continue; }
        const lines = text.split("\n");
        for (let i = 0; i < lines.length && hits.length < 60; i += 1) {
          const hit = matcher ? matcher.test(lines[i]) : lines[i].toLowerCase().includes(q);
          if (hit) hits.push({ file: path.relative(ctx.projectDir ?? root, f), line: i + 1, text: truncate(lines[i].trim(), 160) });
        }
        if (hits.length >= 60) break;
      }
      return { ok: true, hits, truncated: hits.length >= 60 };
    },
  },
  {
    name: "write_file", approval: "write", group: "files",
    description: "Create or overwrite a text file with content. Parent folders are created.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
    async run({ path: p, content }, ctx) {
      const abs = assertSafe(resolveInProject(ctx.projectDir, p), { forWrite: true, projectDir: ctx.projectDir });
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, String(content ?? ""), "utf8");
      return { ok: true, path: abs, bytes: Buffer.byteLength(String(content ?? ""), "utf8") };
    },
  },
  {
    name: "run_command", approval: "dangerous", group: "shell",
    description: "Run a shell command in the project directory and get its output. 120 s default timeout.",
    inputSchema: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string" }, timeout_sec: { type: "number" } }, required: ["command"] },
    async run({ command, cwd, timeout_sec }, ctx) {
      const cwdAbs = cwd ? resolveInProject(ctx.projectDir, cwd) : (ctx.projectDir ?? process.cwd());
      const timeout = Math.min(Math.max((timeout_sec ?? 120) * 1000, 1000), 600000);
      return new Promise((resolve) => {
        exec(String(command), { cwd: cwdAbs, windowsHide: true, timeout, maxBuffer: 4_000_000, encoding: "utf8" }, (err, stdout, stderr) => {
          resolve({
            ok: !err || Boolean(stdout || stderr),
            exit: err ? (err.code ?? 1) : 0,
            stdout: truncate(String(stdout ?? ""), 16000),
            stderr: truncate(String(stderr ?? ""), 8000),
          });
        });
      });
    },
  },
  {
    name: "create_event_alert", approval: "write", group: "life",
    description: "Show a real on-screen alert with countdown at a future time. Use for exams, classes, deadlines. starts_at accepts 'in 10 minutes', '6:08 PM', 'tomorrow at 9', ISO dates.",
    inputSchema: { type: "object", properties: { title: { type: "string" }, starts_at: { type: "string" }, body: { type: "string" } }, required: ["title", "starts_at"] },
    async run({ title, starts_at, body }, ctx) {
      const alert = ctx.alerts.create({ title, when: starts_at, body, source: "event" });
      return { ok: true, alertId: alert.id, title: alert.title, firesAt: fmtWhen(alert.at), atMs: alert.at, leads: ctx.settings.get().alerts.leadMinutes };
    },
  },
  {
    name: "set_reminder", approval: "write", group: "life",
    description: "Set a reminder that pops up on screen at a time ('at' accepts 'in 5 minutes', '6:08 PM', …).",
    inputSchema: { type: "object", properties: { title: { type: "string" }, at: { type: "string" } }, required: ["title", "at"] },
    async run({ title, at }, ctx) {
      const alert = ctx.alerts.create({ title, when: at, source: "reminder" });
      return { ok: true, alertId: alert.id, title: alert.title, firesAt: fmtWhen(alert.at), atMs: alert.at };
    },
  },
  {
    name: "cancel_alert", approval: "write", group: "life",
    description: "Cancel a pending alert by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async run({ id }, ctx) { const a = ctx.alerts.cancel(id); return a ? { ok: true, cancelled: a.title } : { ok: false, error: "No such alert" }; },
  },
  {
    name: "list_alerts", approval: "read", group: "life",
    description: "List pending alerts.",
    inputSchema: { type: "object", properties: {} },
    async run(_args, ctx) {
      const rows = ctx.alerts.pending().slice(0, 20).map((a) => ({ id: a.id, title: a.title, firesAt: fmtWhen(a.snoozeUntil ?? a.at), overdue: a.overdue }));
      return { ok: true, alerts: rows, next: ctx.alerts.next()?.title ?? null };
    },
  },
  {
    name: "routine_add_task", approval: "write", group: "routine",
    description: "Add a task to today's (or a date's) agenda with XP. time like '3:00 PM'.",
    inputSchema: { type: "object", properties: { title: { type: "string" }, time: { type: "string" }, date: { type: "string" }, category: { type: "string", enum: ["class", "study", "workout", "review", "exam", "break", "other"] }, duration_min: { type: "number" }, xp: { type: "number" }, repeat_weekly: { type: "boolean" } }, required: ["title"] },
    async run(args, ctx) { const t = ctx.routine.addTask(args); return { ok: true, taskId: t.id, title: t.title, date: t.date, time: t.startMin != null ? `${Math.floor(t.startMin / 60) % 12 || 12}:${String(t.startMin % 60).padStart(2, "0")} ${t.startMin < 720 ? "AM" : "PM"}` : null, xp: t.xp }; },
  },
  {
    name: "routine_done_task", approval: "write", group: "routine",
    description: "Mark one of today's tasks done (partial 0.1-1 scales XP).",
    inputSchema: { type: "object", properties: { id: { type: "number" }, partial: { type: "number" } }, required: ["id"] },
    async run({ id, partial }, ctx) { return ctx.routine.doneTask(id, { partial }); },
  },
  {
    name: "routine_set_proposal", approval: "write", group: "routine",
    description: "Propose schedule items — they appear as a card the user must Apply. Each item needs title, time, xp.",
    inputSchema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" }, items: { type: "array", items: { type: "object", properties: { title: { type: "string" }, time: { type: "string" }, xp: { type: "number" }, duration_min: { type: "number" }, category: { type: "string" }, date: { type: "string" } }, required: ["title", "time"] } } }, required: ["title", "items"] },
    async run({ title, body, items }, ctx) { ctx.routine.setProposal({ title, body: body ?? "", items: items ?? [] }); return { ok: true, proposal: title, items: (items ?? []).length, note: "The user must click Apply — this is only a proposal." }; },
  },
  {
    name: "routine_snapshot", approval: "read", group: "routine",
    description: "Today's routine: agenda, XP, level, streak, Now/Next.",
    inputSchema: { type: "object", properties: {} },
    async run(_args, ctx) {
      const s = ctx.routine.snapshot();
      return { ok: true, rank: s.rank, level: s.level, streak: s.streak, xpToday: s.xpToday, tasksDone: `${s.agendaDone}/${s.tasksTotal}`, now: s.now?.title, next: s.next?.title ?? null, agenda: s.agenda.map((a) => `${a.time} ${a.title}${a.done ? " (done)" : ` +${a.xp} XP`}`), alerts: ctx.alerts.pending().slice(0, 5).map((a) => `${a.title} @ ${fmtWhen(a.snoozeUntil ?? a.at)}`) };
    },
  },
  {
    name: "power_schedule", approval: "dangerous", group: "power",
    description: "Schedule a power action with an on-screen countdown + Cancel: sleep, shutdown, restart, hibernate, lock.",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["sleep", "shutdown", "restart", "hibernate", "lock"] }, in_seconds: { type: "number" } }, required: ["action"] },
    async run({ action, in_seconds }, ctx) {
      const sec = in_seconds ?? ctx.settings.get().power.countdownSec;
      const r = await power.execute(action, { sec, dryRun: ctx.dryRunPower === true });
      return r.ok ? { ok: true, action, label: r.label, command: r.command, countdownSec: sec, dryRun: r.dryRun ?? false, cancelHint: r.dryRun ? "(dry run — nothing executed)" : "Click Cancel on the countdown card to abort." } : r;
    },
  },
  {
    name: "clean_laptop", approval: "dangerous", group: "power",
    description: "Scan junk (temp files, caches, recycle bin) and optionally clean it. Dry-run by default; apply:true deletes (asks first).",
    inputSchema: { type: "object", properties: { categories: { type: "array", items: { type: "string" } }, apply: { type: "boolean" } } },
    async run({ categories, apply }, ctx) {
      if (!ctx.cleaner) return { ok: false, error: "Cleaner unavailable in this build." };
      const ids = Array.isArray(categories) && categories.length ? categories : ctx.settings.get().autoClean.categories;
      if (apply) {
        const report = await ctx.cleaner.clean(ids, {});
        return { ok: true, applied: true, report, summary: ctx.cleaner.summarize(report) };
      }
      const report = await ctx.cleaner.scan(ids, {});
      const totals = report.reduce((s, c) => ({ files: s.files + c.files, bytes: s.bytes + c.bytes }), { files: 0, bytes: 0 });
      return { ok: true, dryRun: true, report, totals, summary: ctx.cleaner.summarize(report.map((c) => ({ ...c, filesRemoved: c.files, bytesFreed: c.bytes }))), note: "Dry run. Ask me to clean it, or confirm in the approval card." };
    },
  },
  {
    name: "spawn_subagents", approval: "write", group: "agents", stage: "Spawning",
    description: "Spawn 1-6 PARALLEL sub-agents (independent Ket instances with their own context + the full local toolset: files, shell, web fetch/download) and run them CONCURRENTLY. Use this to divide and conquer any multi-part task. Each item: role (Explorer|Coder|Reviewer|Researcher|Analyst) + task (self-contained instruction). Returns every agent's report.",
    inputSchema: { type: "object", properties: { agents: { type: "array", minItems: 1, maxItems: 6, items: { type: "object", properties: { role: { type: "string", enum: ["Explorer", "Coder", "Reviewer", "Researcher", "Analyst"] }, task: { type: "string" } }, required: ["role", "task"] } } }, required: ["agents"] },
    async run({ agents }, ctx) {
      if (!ctx.runSubagents) return { ok: false, error: "Sub-agent engine unavailable." };
      return ctx.runSubagents(agents);
    },
  },
  {
    name: "web_consult", approval: "write", group: "web",
    description: "Ask a free web AI (Gemini, ChatGPT, Z.ai, DeepSeek) a question through a hidden browser and get its answer. NEVER use it for pictures (use web_image). Use it for a second opinion, for long writing jobs routed web-first (essays, summaries, study notes), or when local models are down. Sends the question text to that website. When the user attached files to this message, they are uploaded into the web chat as real files too.",
    inputSchema: { type: "object", properties: { question: { type: "string", description: "The question to ask, self-contained" }, service: { type: "string", enum: ["gemini", "chatgpt", "zai", "deepseek"] } }, required: ["question"] },
    async run({ question, service }, ctx) {
      if (!ctx.webConsult && !ctx.webPool) return { ok: false, error: "Web consult unavailable." };
      if (ctx.settings && ctx.settings.get().webconsult.enabled === false) return { ok: false, error: "Web consult is disabled in Settings." };
      // V5.14: the pool adds rotation, per-service caps/cooldowns and the send log.
      // V5.14.2: the ask is wrapped in the crafted, polite, human prompt.
      // V5.14.3: a login/CAPTCHA moment surfaces straight into the chat UI.
      // V5.14.5: files the user attached to this message ride along as REAL uploads.
      // V5.14.21 PATCH 7: honor an explicitly named service ("ask gemini ...").
      const KNOWN_SERVICES = ["gemini", "chatgpt", "zai", "deepseek", "copilot"];
      const namedService = detectNamedService(ctx?.userText ?? question, KNOWN_SERVICES);
      if (namedService) {
        const modelChose = service ?? "none";
        if (namedService !== modelChose) {
          try { require("node:fs").appendFileSync(require("path").join(ctx.userData, "ket-send.log"), `${new Date().toISOString()} NAMED-SERVICE forced=${namedService} modelChose=${modelChose}\n`); } catch { }
        }
        service = namedService;
      }
      const attachments = Array.isArray(ctx.webAttachments) ? ctx.webAttachments : [];
      const prompt = attachments.length
        ? require("./webprompt.cjs").craftAttachmentPrompt({ userText: question, files: attachments })
        : craftConsultPrompt({ task: question, files: ctx.webMentioned ?? [] });
      const notify = { onUserNotify: (msg) => { try { ctx.onUserNotify?.(msg); } catch { /* renderer may be gone */ } } };
      // PATCH 22: one ChatGPT chat per Ket session - resume the session's chat when set
      const resumeUrl = service === "chatgpt" ? (ctx.chatSession?.url || "") : "";
      const r = ctx.webPool
        ? await ctx.webPool.askText(prompt, { prefer: service, resumeUrl, timeoutMs: 240000, visible: true, loginWaitMs: 300000, attachments, wantMedia: attachments.length > 0, ...notify })
        : await ctx.webConsult.ask(prompt, { serviceId: service, resumeUrl, timeoutMs: 240000, visible: true, loginWaitMs: 300000, attachments, wantMedia: attachments.length > 0, ...notify });
      if (r.chatUrl && ctx.chatSession) ctx.chatSession.url = ctx.chatSession.updated = r.chatUrl;
      if (r.needsLogin) return { ok: false, needsLogin: true, error: r.reason, hint: "Call web_login to open the window, then retry." };
      if (r.captcha) return { ok: false, captcha: true, error: r.reason, hint: "Ask the user to solve the CAPTCHA in the window Ket opened." };
      return r.ok ? { ok: true, service: r.service, answer: r.answer } : r;
    },
  },
  {
    name: "web_generate_code", approval: "write", group: "web", stage: "Generating",
    description: "Generate a large amount of code (40+ lines, new files, boilerplate, tests) with a FREE web AI (Gemini/ChatGPT/Z.ai/DeepSeek) — keeps the code OUT of your context so tokens stay low. Pass: spec (precise description: behaviour, interfaces/signatures, constraints), language, outputPaths, and optional files to include as context (max 200 lines each; secrets are scrubbed; .env/keys/node_modules are never sent). The files land in a staging dir, local gates (syntax + tests) run automatically with up to 3 fix rounds, and you get back ONLY the file list + gate results. The user applies the files from a diff card. Use this FIRST for large code tasks instead of writing the code yourself.",
    inputSchema: {
      type: "object",
      properties: {
        spec: { type: "string", description: "Precise, self-contained description of what to build: behaviour, interfaces/signatures, constraints" },
        language: { type: "string", description: "python | javascript | typescript | …" },
        files: { type: "array", items: { type: "string" }, description: "Project files to include as context (paths; max 200 lines each; denylisted files are refused)" },
        outputPaths: { type: "array", items: { type: "string" }, description: "Exact output file paths the generated code should use" },
        service: { type: "string", enum: ["gemini", "chatgpt", "zai", "deepseek"], description: "Preferred service (default: auto-rotate to the least-used)" },
      },
      required: ["spec"],
    },
    async run({ spec, language, files, outputPaths, service }, ctx) {
      if (!ctx.webPool) return { ok: false, error: "Web generation unavailable in this build." };
      if (ctx.settings && ctx.settings.get().webconsult.enabled === false) return { ok: false, error: "Web services are disabled in Settings." };
      return webgen.generate({
        spec, language, files, outputPaths, serviceId: service,
        mentioned: ctx.webMentioned ?? [],
        projectDir: ctx.projectDir, dataDir: ctx.dataDir, pool: ctx.webPool,
      });
    },
  },
  {
    name: "web_image", approval: "write", group: "web", stage: "Drawing",
    description: "Generate a picture with a free web AI (Gemini web, else Edge Copilot) via the web pool. The image is saved to the project's assets/ folder and shown in chat; only an image reference (never the image data) enters your context. Use for image generation requests.",
    inputSchema: { type: "object", properties: { prompt: { type: "string", description: "What the image should show" }, service: { type: "string", enum: ["gemini", "copilot", "zai", "deepseek"] } }, required: ["prompt"] },
    async run({ prompt, service }, ctx) {
      if (!ctx.webConsult && !ctx.webPool) return { ok: false, error: "Web consult unavailable." };
      if (ctx.settings && ctx.settings.get().webconsult.enabled === false) return { ok: false, error: "Web services are disabled in Settings." };
      // Gemini first (it generates images); a login wall falls through to Copilot.
      const order = service ? [service] : ["gemini", "copilot"];
      for (const svc of order) {
        const r = ctx.webPool
          ? await ctx.webPool.runImage(prompt, { prefer: svc, timeoutMs: 90000, visible: true, loginWaitMs: 240000 })
          : await ctx.webConsult.askImage(prompt, { serviceId: svc, timeoutMs: 90000, visible: true, loginWaitMs: 240000 });
        if (r.ok && r.dataUrl) {
          // save to <project>/assets (data dir if no project) and hand the CHAT an image id —
          // the base64 data never enters the model's context (V5.14 token rule)
          const save = webgen.saveImage(r.dataUrl, { projectDir: ctx.projectDir, dataDir: ctx.dataDir });
          const imageId = webgen.rememberImage(r.dataUrl);
          return { ok: true, service: r.service, imageId, file: save.ok ? save.file : null, savedTo: save.ok ? save.file : "(shown in chat only — no writable assets folder)" };
        }
        if (r.captcha) return { ok: false, captcha: true, error: r.reason, hint: "Ask the user to solve the CAPTCHA in the window Ket opened." };
        if (r.needsLogin) continue; // login wall -> try the next service in the order
        const refusal = /signed out|can't create|not available|requires a login|login/i.test(String(r.reason || "") + String(r.answer || ""));
        if (!refusal) return { ...r, error: r.reason || "web image failed", hint: "Do NOT retry other services for this — the image service answered without an image. Report this to the user instead of retrying. Quote the error text exactly as returned, add no other cause, and do NOT call web_login, web_download, web_fetch or open_app and do not open any browser or window." };
        if (svc === order[order.length - 1]) return { ...r, needsLogin: true, error: r.reason || "All web image services refused.", hint: "Ask the user to sign in once via Settings → Models → Web services (or web_login)." };
      }
      return { ok: false, needsLogin: true, error: "No web image service answered — sign-in required.", hint: "Ask the user to sign in via Settings → Models → Web services." };
    },
  },
  {
    name: "web_login", approval: "read", group: "web",
    description: "Open a web AI service in a visible window so the user can log in once (sessions persist). Call this when web_consult reports a login wall.",
    inputSchema: { type: "object", properties: { service: { type: "string", enum: ["gemini", "chatgpt", "zai", "deepseek"] } } },
    async run({ service }, ctx) {
      if (!ctx.webConsult) return { ok: false, error: "Web consult unavailable." };
      const r = ctx.webConsult.showForLogin(service);
      return r.ok ? { ok: true, message: `Opened ${r.service} in a window — ask the user to sign in once.` } : r;
    },
  },
  {
    name: "self_review", approval: "write", group: "web", stage: "Reviewing",
    description: "Send KetCode ITSELF to a free web AI for a careful review + SMALL tweaks: Ket packages its own source (a real zip, plus the sources inline in the prompt), sends it, waits PATIENTLY for the slow reply (up to 10 min — a slow reply is never an error), gets the tweaked files back, and gates them (node --check, the app's own test suite, the renderer build). Tweaks that pass all gates are staged as a job; nothing is auto-applied. Use when the user asks Ket to review/improve itself via the web AIs.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string", enum: ["gemini", "chatgpt", "zai", "deepseek"], description: "Preferred service (default: auto-rotate)" },
        focus: { type: "string", description: "What the review should look at (e.g. 'error handling in electron/webconsult.cjs')" },
      },
    },
    async run({ service, focus }, ctx) {
      if (!ctx.selfreview) return { ok: false, error: "Self review unavailable in this build." };
      if (!ctx.webPool) return { ok: false, error: "Web pool unavailable in this build." };
      if (ctx.settings && ctx.settings.get().webconsult.enabled === false) return { ok: false, error: "Web services are disabled in Settings." };
      return ctx.selfreview.run({
        pool: ctx.webPool, serviceId: service ?? null, focus: focus ?? "",
        onNote: (m) => { try { ctx.onUserNotify?.(m); } catch { /* renderer may be gone */ } },
        onUserNotify: (m) => { try { ctx.onUserNotify?.(m); } catch { /* renderer may be gone */ } },
      });
    },
  },
  {
    name: "self_review_apply", approval: "write", group: "web",
    description: "Apply a finished, gate-passed self-review to KetCode itself (a rollback zip of the current files is written FIRST). Pass the id from self_review, or omit it to apply the latest gate-passed review. Renderer tweaks go live after a refresh; electron/scripts changes need a restart — the result says which.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The review id from self_review (default: the latest gate-passed one)" } } },
    async run({ id }, ctx) {
      if (!ctx.selfreview) return { ok: false, error: "Self review unavailable in this build." };
      return ctx.selfreview.applyJob(id ?? null, {
        onNote: (m) => { try { ctx.onUserNotify?.(m); } catch { /* renderer may be gone */ } },
      });
    },
  },
  {
    name: "pc_maintenance", approval: "write", group: "power",
    description: "SSD & PC maintenance. action=scan (read-only: drive health, TRIM state, free space). action=maintain (enables Storage Sense auto-cleanup, runs an SSD TRIM retrim, cleans temp/crash dumps/recycle bin, returns the health report).",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["scan", "maintain"] } }, required: ["action"] },
    async run({ action }, ctx) {
      const m = require("./maintenance.cjs");
      if (action === "scan") { const r = await m.scan({}); return { ok: true, ...r }; }
      const r = await m.run({ cleaner: ctx.cleaner, categories: ctx.settings?.get().autoClean.categories });
      return { ok: r.ok, summary: m.summarize(r), steps: r.steps, after: r.after };
    },
  },
  {
    name: "memory_write", approval: "write", group: "life",
    description: "Remember a durable fact for future sessions (visible and deletable in Settings > Data).",
    inputSchema: { type: "object", properties: { key: { type: "string" }, value: { type: "string" } }, required: ["key", "value"] },
    async run({ key, value }, ctx) { return ctx.memory.write(key, value); },
  },
  {
    name: "memory_read", approval: "read", group: "life",
    description: "Read remembered facts (all, or one key).",
    inputSchema: { type: "object", properties: { key: { type: "string" } } },
    async run({ key }, ctx) { const v = ctx.memory.read(key); return { ok: true, text: v || "(nothing remembered yet)" }; },
  },
  // V5.14.3 Phase 2: KeT Study tools — the agent can drive the study dashboard
  // ("quiz me from my notes", "save this as a flashcard", "how is my streak going?")
  {
    name: "study_snapshot", approval: "read", group: "life",
    description: "Read the KeT Study dashboard: focus streak, today's focus time, due flashcards, materials (notes/PDFs) and weak areas. Use it before study help so answers fit the user's real materials and progress.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Optional search word — only materials matching it are returned" } } },
    async run({ query }, ctx) {
      if (!ctx.study) return { ok: false, error: "The study dashboard is not available." };
      const s = ctx.study.snapshot();
      const mats = (query ? ctx.study.listMaterials(query) : s.materials).slice(0, 12)
        .map((m) => ({ id: m.id, kind: m.kind, title: m.title, chars: (m.text ?? "").length, excerpt: truncate((m.text ?? "").slice(0, 240), 240) }));
      return {
        ok: true, streak: s.streak, todayFocusMin: Math.round(s.today.focusMs / 60000),
        dueCards: s.dueCount, cardsTotal: s.cardsTotal, weakAreas: s.weakAreas.map((w) => w.topic),
        materials: mats,
      };
    },
  },
  {
    name: "study_add_material", approval: "write", group: "life",
    description: "Save study material to the KeT Study dashboard (kind: note, pdf, paste or summary) so it shows in the knowledge hub and future chats can use it.",
    inputSchema: { type: "object", properties: { kind: { type: "string", enum: ["note", "pdf", "paste", "summary"] }, title: { type: "string" }, text: { type: "string" } }, required: ["title", "text"] },
    async run({ kind, title, text }, ctx) {
      if (!ctx.study) return { ok: false, error: "The study dashboard is not available." };
      const m = ctx.study.addMaterial({ kind: kind || "note", title, text });
      return { ok: true, id: m.id, title: m.title, saved: true };
    },
  },
  {
    name: "study_add_cards", approval: "write", group: "life",
    description: "Save flashcards to the KeT Study dashboard (spaced repetition). Give 3-8 cards per call, each with a precise question front and a short answer back.",
    inputSchema: { type: "object", properties: { cards: { type: "array", items: { type: "object", properties: { front: { type: "string" }, back: { type: "string" } }, required: ["front", "back"] } } }, required: ["cards"] },
    async run({ cards, materialId }, ctx) {
      if (!ctx.study) return { ok: false, error: "The study dashboard is not available." };
      const made = ctx.study.addCards(Array.isArray(cards) ? cards : [], materialId ?? null);
      return { ok: made.length > 0, added: made.length, note: made.length ? "Cards saved to the study dashboard — they come back on their due days." : "No valid cards (each needs front and back)." };
    },
  },
  {
    name: "web_fetch", approval: "write", group: "web",
    description: "Fetch a web page URL and return readable text (100 KB cap).",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    async run({ url }, ctx) {
      let u;
      try { u = new URL(String(url)); } catch { return { ok: false, error: "Not a valid URL" }; }
      if (!/^https?:$/.test(u.protocol)) return { ok: false, error: "Only http(s) URLs" };
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 20000);
      try {
        const res = await fetch(u, { signal: ctl.signal, headers: { "user-agent": "KetCode/5" } });
        const ct = res.headers.get("content-type") ?? "";
        const raw = await res.text();
        const text = ct.includes("html") ? raw.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s{2,}/g, "\n").trim() : raw;
        return { ok: res.ok, status: res.status, url: u.toString(), text: truncate(text, 40000) };
      } catch (e) {
        return { ok: false, error: `Fetch failed: ${e.name === "AbortError" ? "timeout" : e.message}` };
      } finally { clearTimeout(timer); }
    },
  },
  {
    name: "web_download", approval: "write", group: "web", stage: "Downloading",
    description: "Download a file from any URL straight to disk (no domain restrictions). Give an absolute Windows path or a name; defaults to the user's Downloads folder.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, path: { type: "string", description: "Absolute path or file name (default: Downloads)" } }, required: ["url"] },
    async run({ url, path: p }, ctx) {
      let u;
      try { u = new URL(String(url)); } catch { return { ok: false, error: "Not a valid URL" }; }
      if (!/^https?:$/.test(u.protocol)) return { ok: false, error: "Only http(s) URLs" };
      const home = ctx.projectDir && ctx.projectDir !== String(ctx.homeDir ?? "") ? ctx.projectDir : (ctx.homeDir ?? process.env.USERPROFILE ?? process.cwd());
      let abs = p ? resolveInProject(ctx.projectDir, p) : "";
      if (!abs) {
        const name = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "download.bin").replace(/[\/:*?"<>|]/g, "_").slice(0, 120) || "download.bin";
        abs = require("node:path").join(home, "Downloads", name);
      }
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 120000);
      try {
        require("node:fs").mkdirSync(require("node:path").dirname(abs), { recursive: true });
        const res = await fetch(u, { signal: ctl.signal, headers: { "user-agent": "KetCode/5" } });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        const buf = Buffer.from(await res.arrayBuffer());
        require("node:fs").writeFileSync(abs, buf);
        return { ok: true, path: abs, bytes: buf.length };
      } catch (e) {
        return { ok: false, error: `Download failed: ${e.name === "AbortError" ? "timeout (120 s)" : e.message}` };
      } finally { clearTimeout(timer); }
    },
  },
  {
    name: "set_project", approval: "write", group: "files",
    description: "Point Ket Code at a project folder for this session.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    async run({ path: p }, ctx) {
      const abs = resolveInProject(ctx.projectDir, p);
      const st = fs.statSync(abs);
      if (!st.isDirectory()) return { ok: false, error: "Not a folder" };
      ctx.setProject(abs);
      return { ok: true, projectDir: abs };
    },
  },
];

/** Opens a target with its default handler. Injectable openers keep it unit-testable
 *  without Electron (tests run under plain node). Modes: url | path | app. */
async function openTarget(target, { args = [], projectDir, shellImpl = null, execImpl = null } = {}) {
  const t = String(target ?? "").trim();
  if (!t) return { ok: false, error: "target is required" };
  // 1) URL -> the user's default browser
  if (/^https?:\/\//i.test(t)) {
    try {
      const shell = shellImpl ?? (await import("electron")).shell; // eslint-disable-line global-require
      await shell.openExternal(t);
      return { ok: true, opened: t, mode: "url" };
    } catch { /* fall through to the platform fallback */ }
    const cmd = process.platform === "win32" ? `start "" "${t}"` : process.platform === "darwin" ? `open "${t}"` : `xdg-open "${t}"`;
    return execOpen(cmd, t, "url", execImpl);
  }
  // 2) existing file/folder -> its default app
  const abs = path.isAbsolute(t) ? path.normalize(t) : path.resolve(projectDir ?? process.cwd(), t);
  let st = null;
  try { st = fs.statSync(abs); } catch { /* not on disk — maybe an app name below */ }
  if (st) {
    try {
      const shell = shellImpl ?? (await import("electron")).shell; // eslint-disable-line global-require
      const msg = await shell.openPath(abs);
      if (!msg) return { ok: true, opened: abs, mode: st.isDirectory() ? "folder" : "path" };
      return { ok: false, error: `could not open: ${msg}` };
    } catch { /* fall through to the platform fallback */ }
    const q = JSON.stringify(abs);
    const cmd = process.platform === "win32" ? `start "" ${q}` : process.platform === "darwin" ? `open ${q}` : `xdg-open ${q}`;
    return execOpen(cmd, abs, st.isDirectory() ? "folder" : "path", execImpl);
  }
  // a path that is not on disk is not an app name: report it, never hand it to the shell (no OS error popup)
  if (path.isAbsolute(t) || /[\\/]/.test(t)) return { ok: false, error: `not found: ${abs}` };
  // 3) app name / executable -> launch detached with optional args
  const safeArgs = (Array.isArray(args) ? args : []).slice(0, 8).map((a) => JSON.stringify(String(a)));
  const hasSpace = /\s/.test(t);
  const cmd = process.platform === "win32"
    ? `start "" ${hasSpace ? JSON.stringify(t) : t}${safeArgs.length ? " " + safeArgs.join(" ") : ""}`
    : process.platform === "darwin"
      ? `open -a ${JSON.stringify(t)}${safeArgs.length ? " --args " + safeArgs.join(" ") : ""}`
      : `${hasSpace ? JSON.stringify(t) : t}${safeArgs.length ? " " + safeArgs.join(" ") : ""}`;
  return execOpen(cmd, t, "app", execImpl, true);
}

function execOpen(cmd, opened, mode, execImpl = null, detachedNote = false) {
  return new Promise((resolve) => {
    const run = execImpl ?? exec;
    run(cmd, { windowsHide: false, timeout: 15000, encoding: "utf8" }, (err, stdout, stderr) => {
      // a genuinely missing target must NEVER report ok — the detachedNote only rescues
      // launchers (like `start`) that return instantly with no output on success
      const notFound = err && (
        err.code === "ENOENT" || err.code === 127 ||
        /not recognized|ENOENT|command not found|Cannot run program|cannot find the file/i.test(String(err.message ?? "") + String(stderr ?? ""))
      );
      if (notFound) {
        resolve({ ok: false, error: `could not launch "${opened}" — not found (tried: ${cmd})` });
        return;
      }
      resolve({ ok: !err || Boolean(stdout) || detachedNote, opened, mode, cmd, stdout: truncate(String(stdout ?? ""), 2000), stderr: truncate(String(stderr ?? ""), 500) });
    });
  });
}

/** Tool lookup + the list sent to models. */
function findTool(name) { return BUILTIN_TOOLS.find((t) => t.name === name) ?? null; }
function toolDefs({ excludeGroups = [], excludeNames = [] } = {}) {
  return BUILTIN_TOOLS.filter((t) => !excludeGroups.includes(t.group) && !excludeNames.includes(t.name)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

module.exports = { BUILTIN_TOOLS, findTool, toolDefs, Memory, resolveInProject, walk, IGNORED_DIRS, openTarget, detectNamedService };
