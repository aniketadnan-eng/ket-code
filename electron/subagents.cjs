// KetCode V5.14.7 - parallel sub-agents.
// One spawn_subagents call fans a task out to N workers. Each worker has its own
// isolated message history, a role prompt and the local toolset (minus the slow
// browser tools). They run concurrently via Promise.allSettled; one failing never
// kills the others.
// KetCode V6.0 - PATCH 3: bounded "scout & critic" cloud workers (depth strictly 1).
//   scout:  reads target files LOCALLY, one strict cloud extraction call, <= 1,200 chars back.
//   critic: goal + unified diff ONLY (never the whole repo), gated by `node --check`
//           BEFORE any cloud call; must answer structured JSON { verdict, issues }.
// Cloud workers never execute tools and never spawn sub-agents. Legacy task shape and
// the V5.14.7 code path are untouched — pure-legacy calls behave exactly as before.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { truncate } = require("./util.cjs");
const { findTool, toolDefs } = require("./tools.cjs");
const providers = require("./providers.cjs");
const cloudPool = require("./cloud-pool.cjs");
const { isLocalModelEntry } = require("./local-model.cjs");
const { stripToolXml } = require("./breakers.cjs");

const MAX_STEPS = 6;
const FAST_ROLES = new Set(["Explorer", "Researcher"]);

// PATCH 3 (V6) bounded-worker limits — spec TASK 3.
const WORKER_DEPTH = 1;        // sub-agents can NEVER spawn sub-agents
const SCOUT_MAX_CHARS = 1200;  // scout extraction cap
const SCOUT_FILE_HEAD = 1500;  // chars of a single file fed into the scout context
const SCOUT_MAX_LINES = 200;   // line window per file
const SCOUT_CONTEXT_CAP = 6000; // total numbered-excerpt budget for one scout task
const CRITIC_DIFF_CAP = 8000;  // diff budget sent to the cloud critic

const ROLES = {
  Explorer: "You are an Explorer sub-agent. Investigate files, folders and command output and report ONLY verified FACTS with exact file:line citations; note any part cut by a [TRUNCATED ...] footer; never dump raw file contents, tool JSON or tool narration. Read-only work. Terse, no preamble. If the code is fine, say 'No defects found in the inspected lines'.",
  Coder: "You are a Coder sub-agent. Write or edit the code for EXACTLY your subtask using the file tools. Verify syntax where cheap. Report files changed plus a one-line summary each.",
  Reviewer: "You are a Reviewer sub-agent. Read the relevant files and report concrete problems (bugs, wrong paths, broken syntax) with file:line references; never report a bug from unread lines, and 'No defects found in the inspected lines' is a valid answer. Do not edit anything.",
  Researcher: "You are a Web Researcher sub-agent. Use web_fetch / web_download / run_command(curl) for EXACTLY your subtask and report the findings with source URLs. Terse.",
  Analyst: "You are an Analyst sub-agent. Reason over the provided context and report a short, decisive analysis. No tools unless one is obviously required.",
};

// Slow browser-driving tools and recursion are never given to workers.
const WORKER_EXCLUDED = ["web_consult", "web_generate_code", "web_image", "web_login", "self_review", "self_review_apply", "spawn_subagents"];

function truncateDeep(v, n = 2000, depth = 0) {
  if (typeof v === "string") return v.length > n ? v.slice(0, n) + "...[truncated]" : v;
  if (depth > 6 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.slice(0, 30).map((x) => truncateDeep(x, n, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) o[k] = truncateDeep(x, n, depth + 1);
  return o;
}

function cfg(ctx) {
  const s = ctx.settings?.get?.() ?? {};
  const c = s.subagents ?? s.pipeline?.subagents ?? {};
  return { enabled: c.enabled !== false, max: Math.max(1, Math.min(Number(c.max) || 1, 6)) };
}

/** Workers obey the same gate as the main agent.
 *  read = always. write = auto mode or Full access. dangerous (shell, power, clean) = Full access only.
 *  Plan mode = read-only. */
function canRun(tool, ctx, mode) {
  if (!tool.approval || tool.approval === "read") return true;
  if (mode === "plan") return false;
  if (ctx.fullAccess === true || mode === "auto") return true;
  return false;
}

// Windows: run_command goes through cmd.exe, so PowerShell syntax must be wrapped explicitly.
const PS_RE = /\b(?:Get|Set|New|Remove|Select|Where|ForEach|Write|Test|Invoke|Out|Start|Copy|Move|Add|Join|Split|Measure|Sort|Format|Import|Export|ConvertTo|ConvertFrom)-[a-z]+\b|\$env:|\$_\b|\|\s*%\s*\{/i;
const PS_PREFIX_RE = /^\s*(?:powershell|pwsh)(?:\.exe)?\s/i;

/** Wrap PowerShell-looking commands for cmd.exe (UTF-16LE -EncodedCommand: no quoting issues). */
function wrapPowerShell(command, platform = process.platform) {
  const c = String(command ?? "");
  if (platform !== "win32" || !c || PS_PREFIX_RE.test(c) || !PS_RE.test(c)) return c;
  return `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(c, "utf16le").toString("base64")}`;
}

/** Keep a worker's tool call inside the project: run_command always runs with cwd = projectRoot
 *  (an absent or out-of-root cwd is replaced) and PowerShell syntax is wrapped for cmd.exe. */
function pinToolArgs(name, args, projectRoot, platform = process.platform) {
  const a = { ...(args ?? {}) };
  if (name !== "run_command") return a;
  const cwd = a.cwd ? path.resolve(projectRoot, String(a.cwd)) : projectRoot;
  const rel = path.relative(projectRoot, cwd);
  a.cwd = rel.startsWith("..") || path.isAbsolute(rel) ? projectRoot : cwd;
  a.command = wrapPowerShell(a.command, platform);
  return a;
}

/** Local entry for 429 exhaustion: any entry the shared classifier calls local (the user's
 *  saved Local core, whatever port it serves), else the default PolyStrata entry. */
function localEntryFor(entries) {
  return (entries ?? []).find((e) => e && isLocalModelEntry(e)) ?? cloudPool.LOCAL_ENTRY;
}

// V5.14.8 result contract: every sub-agent result carries the files it really changed, the
// commands it really ran and an honest verdict. All of it comes from TOOL RESULTS, never
// from the worker's own words, so a claim with no evidence cannot pass as work.
const WRITE_TOOLS = new Set(["write_file", "edit_file", "apply_patch", "str_replace"]);
function contractOf(toolResults, report = "") {
  const files = [];
  const filesRead = [];
  const ran = [];
  let wrote = 0, failed = 0;
  for (const t of toolResults ?? []) {
    const r = t?.result ?? {};
    if (r.denied) { failed += 1; continue; }
    if (WRITE_TOOLS.has(t?.name) && r.ok !== false) {
      wrote += 1;
      const p = String(r.path ?? t?.args?.path ?? t?.args?.file_path ?? "").trim();
      if (p && !files.includes(p)) files.push(p);
    }
    if (t?.name === "read_file" && r.ok !== false) { const rp = String(r.path ?? t?.args?.path ?? t?.args?.file_path ?? "").trim(); if (rp && !filesRead.includes(rp)) filesRead.push(rp); }
    if (t?.name === "run_command" && r.ok !== false) {
      const cmd = String(t?.args?.command ?? "").trim();
      if (cmd) ran.push({ cmd: truncate(cmd, 200), exitCode: r.exitCode ?? null });
    }
    if (r.ok === false) failed += 1;
  }
  const verdict = failed && !wrote ? "failed" : (wrote ? (failed ? "partial" : "changed") : "report-only");
  return { filesChanged: files, files, filesRead, ran, verdict };
}

/** V5.14.7 legacy worker engine — body UNCHANGED; only reached for legacy-shaped tasks. */
async function runLegacy(tasks, { ctx, entries, emit, signal, mode = "auto", roleEntry = null } = {}) {
  if (typeof tasks === "string") { try { tasks = JSON.parse(tasks); } catch { tasks = []; } }
  const c = cfg(ctx);
  if (!c.enabled) return { ok: false, error: "Sub-agents are disabled in Settings." };
  const list = (Array.isArray(tasks) ? tasks : []).filter((t) => t && t.task).slice(0, c.max);
  if (!list.length) return { ok: false, error: "No sub-agent tasks given." };
  const workerEntries = [roleEntry, ...(entries ?? [])].filter(Boolean);
  if (!workerEntries.length) return { ok: false, error: "No model available for sub-agents." };

  const workerDefs = (toolDefs({ excludeNames: WORKER_EXCLUDED }) ?? []);
  const projectRoot = path.resolve(ctx.projectDir ?? ctx.rootDir ?? ".");
  const workerCtx = { ...ctx, projectDir: projectRoot };

  const runOne = async (t, idx) => {
    const id = `sa${idx + 1}`;
    const role = ROLES[t.role] ? t.role : "Analyst";
    // fast pool (Decider model) for read/fetch roles, smart pool (coder or chat model) for the rest
    const entry = (FAST_ROLES.has(role) && ctx.roleEntry?.("decider")) || workerEntries[0];
    const note = (state, text, result) => {
      try { emit?.({ subagent: { id, role, task: truncate(String(t.task), 200), state, note: text, result: result === undefined ? undefined : truncateDeep(result, 300) } }); } catch { /* UI only */ }
    };
    note("running", "started");
    let repoHint = ""; try { const m = require("./repomap.cjs").getRepoMap(projectRoot); if (m) repoHint = `\nREPO MAP (trust over blind list_dir):\n${truncate(m, 3500)}`; } catch {}
    const sys = `${ROLES[role]} You are sub-agent ${idx + 1} of ${list.length}, spawned by the Ket orchestrator. Project folder: ${projectRoot}. OS is Windows (run_command uses cmd.exe; never run git unless .git exists). Subtask: ${truncate(String(t.task), 500)}. Do not stop after listing directories -- call read_file on actual source files before reporting. Max ${MAX_STEPS} steps, then give your final report as plain text.${repoHint}`;
    const msgs = [
      { role: "system", text: sys },
      { role: "user", text: String(t.task) },
    ];
    const toolResults = [];
    let report = "";
    let finalReport = "";
    let activeEntry = entry;
    let xmlRetries = 0;
    const candidates = [entry, ...workerEntries.filter((e) => e !== entry), localEntryFor(workerEntries)].filter(Boolean);
    let candIdx = 0;
    for (let step = 0; step < MAX_STEPS; step += 1) {
      if (signal?.aborted) { note("failed", "aborted"); return { id, role, task: t.task, report, toolResults, failed: "aborted" }; }
      const last = step === MAX_STEPS - 1;
      const req = {
        messages: msgs, tools: last ? undefined : workerDefs, toolChoice: last ? undefined : "auto", maxTokens: 1500, temperature: 0.3, stream: false,
        url: activeEntry.url, protocol: activeEntry.protocol, model: activeEntry.model, apiKey: activeEntry.apiKey,
      };
      let res;
      try {
        res = await cloudPool.withGate(activeEntry, () => providers.completeWithFallback(req, () => {}, { signal, timeoutMs: 60000 }));
        ctx.usage?.record?.(activeEntry.id);
      } catch (e) {
        if (ctx.breaker?.recordFailure) { try { ctx.breaker.recordFailure(activeEntry.id || activeEntry.url); } catch { /* ignore */ } }
        while (candIdx + 1 < candidates.length && !signal?.aborted) {
          candIdx += 1;
          const nextEntry = candidates[candIdx];
          if (nextEntry.url === activeEntry.url && nextEntry.model === activeEntry.model) continue;
          note("running", `failing over from ${sanitizeEntryInfo(activeEntry)} to ${sanitizeEntryInfo(nextEntry)}`);
          activeEntry = nextEntry;
          try {
            res = await providers.completeWithFallback({ ...req, url: activeEntry.url, protocol: activeEntry.protocol, model: activeEntry.model, apiKey: activeEntry.apiKey }, () => {}, { signal, timeoutMs: 60000 });
            break;
          } catch (e2) {
            if (ctx.breaker?.recordFailure) { try { ctx.breaker.recordFailure(activeEntry.id || activeEntry.url); } catch { /* ignore */ } }
            e = e2;
          }
        }
        if (!res) {
          const msg = `[${sanitizeEntryInfo(activeEntry)}] ${String(e?.message ?? e)}`;
          note("failed", truncate(msg, 120));
          return { id, role, task: t.task, report, toolResults, failed: msg };
        }
      }
      const calls = (res.toolCalls ?? []).slice(0, 3);
      if (!calls.length) finalReport = res.text ?? "";
      else if (res.text && /[a-z]/i.test(res.text)) report = res.text; // interim narration only
      if (!calls.length && !last && hasRawToolMarkup(res.text)) {
        if (xmlRetries < 1) {
          xmlRetries += 1;
          msgs.push({ role: "assistant", text: res.text });
          msgs.push({ role: "user", text: "REJECTED: You emitted raw XML tool markup (<tool_call>/<function_calls>/<invoke>) instead of native tool calls. Call the tool using structured tool_calls now." });
          continue;
        }
        if (candIdx + 1 < candidates.length) {
          candIdx += 1;
          activeEntry = candidates[candIdx];
          xmlRetries = 0;
          note("running", `XML leak on previous slot — failing over to ${sanitizeEntryInfo(activeEntry)}`);
          continue;
        }
        const msg = `[${sanitizeEntryInfo(activeEntry)}] Worker emitted raw XML tool markup instead of structured tool_calls`;
        note("failed", truncate(msg, 120));
        return { id, role, task: t.task, report, toolResults, failed: msg };
      }
      if (!calls.length) break;
      msgs.push({ role: "assistant", text: res.text ?? "", toolCalls: calls });
      for (const call of calls) {
        const tool = findTool(call.name);
        let result;
        if (!tool || WORKER_EXCLUDED.includes(call.name)) result = { ok: false, error: `Unknown tool "${call.name}"` };
        else if (!canRun(tool, workerCtx, mode)) result = { ok: false, denied: true, error: "Not allowed for sub-agents in this mode. Report what you need and the orchestrator will do it." };
        else {
          try { result = await tool.run(pinToolArgs(call.name, call.args, projectRoot), workerCtx); }
          catch (e) { result = { ok: false, error: String(e?.message ?? e) }; }
        }
        toolResults.push({ name: call.name, args: call.args, result });
        note("running", call.name, result);
        msgs.push({ role: "tool", toolCallId: call.id, toolName: call.name, text: JSON.stringify(truncateDeep(result, 3000)) });
      }
      const readCount = toolResults.filter((x) => x?.name === "read_file" && x?.result?.ok !== false).length;
      const needsReads = /\b(?:read|review|audit|inspect|check|logic|bug|lean)\b/i.test(String(t.task)) && readCount === 0 && !last;
      msgs.push({ role: "user", text: needsReads ? "You have not read any source file yet. Call read_file on the target source files now before reporting." : "If more files need reading, editing, or verification, call the next tool now; otherwise give your final factual report (no preamble)." });
    }
    // OpenCode task.ts pattern: budget ran out on tool calls -> ONE synthesis-only call (no tools)
    // so the parent gets a clean fact report instead of a trace dump or stale narration.
    if (!finalReport && !signal?.aborted && toolResults.length) {
      msgs.push({ role: "user", text: "Tool phase complete. Do NOT call any tools. Using ONLY the verified tool results above, write a concise, line-numbered factual summary answering the assigned task. Never paste raw tool logs or invent unread code." });
      try {
        const fin = await providers.completeWithFallback({
          messages: msgs, tools: undefined, toolChoice: undefined, maxTokens: 1200, temperature: 0.2, stream: false,
          url: activeEntry.url, protocol: activeEntry.protocol, model: activeEntry.model, apiKey: activeEntry.apiKey,
        }, () => {}, { signal, timeoutMs: 60000 });
        ctx.usage?.record?.(activeEntry.id);
        if (fin?.text && String(fin.text).trim()) finalReport = fin.text;
      } catch { /* best-effort: tool results are still returned */ }
    }
    const clean = stripToolXml(finalReport || report);
    note("done", truncate(clean, 160));
    return { id, role, task: t.task, report: clean || "No report text returned.", toolResults, failed: "", ...contractOf(toolResults, clean) };
  };

  const maxConcurrent = Number(ctx?.maxConcurrent ?? (ctx?.swarm ? list.length : 1)) || 1;
  const agents = new Array(list.length);
  if (maxConcurrent <= 1) {
    for (let i = 0; i < list.length; i += 1) {
      try { agents[i] = await runOne(list[i], i); }
      catch (err) { agents[i] = { id: `sa${i + 1}`, role: list[i].role ?? "Analyst", task: list[i].task, report: "", toolResults: [], failed: String(err?.message ?? err) }; }
    }
  } else {
    const settled = await Promise.allSettled(list.map((t, i) => runOne(t, i)));
    for (let i = 0; i < settled.length; i += 1) {
      const r = settled[i];
      agents[i] = r.status === "fulfilled"
        ? r.value
        : { id: `sa${i + 1}`, role: list[i].role ?? "Analyst", task: list[i].task, report: "", toolResults: [], failed: String(r.reason?.message ?? r.reason) };
    }
  }
  return { ok: true, agents };
}

/** Compact text for the orchestrator. */
function digest(agents) {
  return (agents ?? []).map((a, i) => {
    const files = Array.isArray(a?.filesChanged) ? a.filesChanged : [];
    const ran = Array.isArray(a?.ran) ? a.ran : [];
    const read = Array.isArray(a?.filesRead) ? a.filesRead : [];
    const fact = `facts: ${files.length ? `files changed: ${files.join(", ")}` : "no file was changed"} - ${read.length ? `files read: ${read.join(", ")}` : "no file was read"} - ${ran.length ? `commands run: ${ran.map((r) => r.cmd).join(" | ")}` : "no command was run"}${a?.verdict ? ` - verdict: ${a.verdict}` : ""}${a?.fabrication ? " - WARNING: the report claims work that no tool result backs" : ""}`;
    return `SUB-AGENT ${i + 1} [${a.role}] - ${a.task}\n${a.failed ? `FAILED: ${a.failed}` : `report: ${truncate(a.report ?? "", 2000)}`}\n${fact}`;
  }).join("\n\n");
}

// ---------------------------------------------------------------------------
// PATCH 3 (V6): bounded scout & critic cloud workers. Depth is strictly 1,
// cloud workers get NO tools, and every cloud dispatch goes through the
// resilient pool (cloud-pool.cjs: circuit breaker + strict validator + local
// fallback). Deterministic local reads and `node --check` are the source of truth.
// ---------------------------------------------------------------------------

/** Accepts both shapes: the legacy { ctx, entries, emit, ... } wrapper and a bare V6 ctx. */
function normalizeOpts(opts = {}) {
  const inner = opts.ctx ?? opts;
  return {
    inner,
    entries: opts.entries ?? inner.entries ?? [],
    emit: opts.emit ?? inner.emit,
    signal: opts.signal ?? inner.signal,
    rootDir: path.resolve(opts.rootDir ?? inner.rootDir ?? inner.projectDir ?? "."), // pinned project root
    callProvider: opts.callProvider ?? inner.callProvider ?? null, // test injection; null => pool default
    breaker: opts.breaker ?? inner.breaker ?? null,
    timeoutMs: opts.timeoutMs ?? inner.timeoutMs,
    sleep: opts.sleep ?? inner.sleep,
    onEvent: opts.onEvent ?? null,
  };
}

function sanitizeEntryInfo(entry) {
  if (!entry) return "unknown/unknown (unknown)";
  const provider = entry.provider || entry.id || "unknown";
  const model = entry.model || "unknown";
  let hostPort = "unknown";
  try { if (entry.url) hostPort = new URL(entry.url).host || "unknown"; } catch { /* ignore */ }
  return `${provider}/${model} (${hostPort})`;
}

function hasRawToolMarkup(text) {
  return /<(?:tool_call|function_calls|invoke|function\s*=)/i.test(String(text || ""));
}

/** One pooled cloud call. In production (no injected transport) an exhausted pool runs on local Qwen4. */
function dispatchPooled(taskSpec, o) {
  return cloudPool.dispatchWorkerTask(taskSpec, o.entries, {
    signal: o.signal, timeoutMs: o.timeoutMs, breaker: o.breaker, sleep: o.sleep,
    callProvider: o.callProvider ?? undefined, onEvent: o.onEvent,
    local: o.callProvider ? undefined : localEntryFor(o.entries),
  });
}

/** PATCH 3 scout: read files locally, ONE strict cloud extraction call, cap <= SCOUT_MAX_CHARS.
 *  On cloud failure the deterministic local symbol extraction takes over (fallback guarantee). */
async function runScout(spec, o, idx) {
  const id = `scout${idx + 1}`;
  const files = (Array.isArray(spec.files) ? spec.files : []).filter(Boolean);
  const goal = String(spec.goal ?? spec.task ?? "Summarize the relevant code.");
  const note = (state, text, result) => {
    try { o.emit?.({ subagent: { id, role: "scout", task: truncate(goal, 200), state, note: text, result: result === undefined ? undefined : truncateDeep(result, 300) } }); } catch { /* UI only */ }
  };
  note("running", "started");
  // 1) Deterministic LOCAL read — the cloud worker never touches disk (spec guardrail).
  const chunks = [];
  let used = 0;
  for (const rel of files) {
    if (used >= SCOUT_CONTEXT_CAP) break;
    let text = null;
    try { text = fs.readFileSync(path.resolve(o.rootDir ?? ".", String(rel)), "utf8"); }
    catch { chunks.push(`== ${rel} ==\n(unreadable)`); continue; }
    const lines = text.split(/\r\n|\n|\r/);
    const numbered = lines.slice(0, SCOUT_MAX_LINES).map((l, i) => `${i + 1}: ${l}`).join("\n");
    const chunk = `== ${rel} ==\n${truncate(numbered, SCOUT_FILE_HEAD)}`;
    chunks.push(chunk);
    used += chunk.length;
  }
  // 2) One bounded cloud call through the resilient pool (breaker + validator + fallback).
  const taskSpec = {
    kind: "analysis",
    prompt: `${goal}\n\nFILES (numbered lines):\n${chunks.join("\n\n")}\n\nSTRICT: extract ONLY the relevant line numbers, function contracts and dependencies for this goal. Max ${SCOUT_MAX_CHARS} characters. No code dumps, no preamble, no placeholders.`,
    maxTokens: 600,
  };
  const out = await dispatchPooled(taskSpec, o);
  if (out.ok) {
    const report = truncate(String(out.result?.text ?? ""), SCOUT_MAX_CHARS);
    note("done", truncate(report, 160));
    return { id, role: "scout", task: goal, report, provider: out.provider, local: out.local === true, toolResults: [] };
  }
  // 3) Local fallback guarantee: deterministic symbol extraction, still capped.
  const localReport = localScoutReport(files, o.rootDir);
  if (!localReport) {
    note("failed", truncate(String(out.reason), 160));
    return { id, role: "scout", task: goal, report: "", toolResults: [], failed: String(out.reason) };
  }
  note("done", `local fallback: ${truncate(localReport, 120)}`);
  return { id, role: "scout", task: goal, report: localReport, local: true, toolResults: [], cloudNote: String(out.reason) };
}

/** Deterministic fallback extraction: top-level function/class/arrow-const symbols with line numbers. */
function localScoutReport(files, rootDir) {
  const parts = [];
  for (const rel of files) {
    let text = null;
    try { text = fs.readFileSync(path.resolve(rootDir ?? ".", String(rel)), "utf8"); } catch { continue; }
    const lines = text.split(/\r\n|\n|\r/);
    lines.forEach((line, i) => {
      const m = /^(?:async\s+)?(?:function\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/.exec(line);
      if (m) parts.push(`${rel}:${i + 1} ${m[1] ?? m[2] ?? m[3]}`);
    });
    if (parts.join("\n").length >= SCOUT_MAX_CHARS) break;
  }
  return truncate(parts.join("\n"), SCOUT_MAX_CHARS);
}

/** File paths touched by a unified diff (+++/---/diff --git lines), /dev/null excluded. */
function filesFromDiff(diff) {
  const set = new Set();
  for (const line of String(diff).split(/\r?\n/)) {
    const m = /^\+\+\+\s+b\/(.+)$/.exec(line) || /^---\s+a\/(.+)$/.exec(line) || /^diff --git a\/(.+?)\s+b\/(.+)$/.exec(line);
    if (!m) continue;
    for (const p of [m[1], m[2]]) {
      const t = String(p ?? "").trim();
      if (t && t !== "/dev/null") set.add(t);
    }
  }
  return [...set];
}

/** PATCH 3 deterministic gate: `node --check` every changed file that exists on disk.
 *  Runs BEFORE any cloud call — code that doesn't parse never wastes a cloud review. */
function syntaxGate(files, rootDir) {
  const issues = [];
  for (const rel of files) {
    const abs = path.resolve(rootDir ?? ".", rel);
    if (!fs.existsSync(abs)) continue; // deleted files can't be syntax-checked
    let r;
    try { r = spawnSync(process.execPath, ["--check", abs], { timeout: 10000, encoding: "utf8", windowsHide: true }); }
    catch (e) { issues.push({ file: rel, line: null, severity: "error", fix: `node --check could not run: ${truncate(String(e?.message ?? e), 160)}` }); continue; }
    if (r.status !== 0) {
      const errLines = String(r.stderr ?? "").split(/\r?\n/);
      const synLine = errLines.find((l) => /SyntaxError/.test(l)) ?? errLines.find(Boolean) ?? "syntax error";
      const lineMatch = /:(\d+)/.exec(synLine);
      issues.push({ file: rel, line: lineMatch ? Number(lineMatch[1]) : null, severity: "error", fix: `node --check failed: ${truncate(synLine.trim(), 200)}` });
    }
  }
  return issues;
}

/** Parse the critic's structured JSON (fences stripped). A critic we cannot parse is a
 *  conservative FAIL — never a silent PASS (spec TASK 3: malformed-JSON fallback). */
function parseCriticJson(res) {
  const text = String(res?.text ?? "");
  const unfenced = text.replace(/```(?:json)?/gi, "").trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  let obj = null;
  if (start >= 0 && end > start) { try { obj = JSON.parse(unfenced.slice(start, end + 1)); } catch { obj = null; } }
  const verdict = String(obj?.verdict ?? "").toUpperCase();
  if (!obj || typeof obj !== "object" || (verdict !== "PASS" && verdict !== "FAIL") || !Array.isArray(obj.issues)) {
    return { verdict: "FAIL", issues: [], parseError: "critic returned malformed JSON — treated as FAIL (conservative)", raw: truncate(text, 400) };
  }
  return { verdict, issues: obj.issues.slice(0, 20) };
}

const CRITIC_SYSTEM = 'You are a strict code critic for the Ket orchestrator. Review ONLY the goal and the unified diff below — never imagine files you cannot see. Check for: broken imports, missing module.exports, syntax bugs, unaddressed edge cases. Reply with ONLY valid JSON: {"verdict":"PASS"|"FAIL","issues":[{"file":"path","line":12,"severity":"error"|"warning"|"info","fix":"one-line concrete fix"}]}. No prose, no code fences, no placeholders.';

/** PATCH 3 critic entry point (spec TASK 3). Gate order: empty diff -> node --check -> cloud.
 *  Cloud down => deterministic gate result with local:true (the local orchestrator reviews semantics). */
async function runCriticReview(goal, unifiedDiff, ctx = {}) {
  const o = normalizeOpts(ctx);
  const diff = String(unifiedDiff ?? "");
  if (!diff.trim()) return { verdict: "PASS", issues: [], local: true, note: "empty diff — nothing to review (no cloud call spent)" };
  const gateIssues = syntaxGate(filesFromDiff(diff), o.rootDir);
  if (gateIssues.length) return { verdict: "FAIL", issues: gateIssues, gate: "node --check", local: true };
  const taskSpec = {
    kind: "analysis",
    prompt: `${CRITIC_SYSTEM}\n\nGOAL:\n${truncate(String(goal ?? ""), 1000)}\n\nUNIFIED DIFF:\n${truncate(diff, CRITIC_DIFF_CAP)}`,
    maxTokens: 1200,
  };
  const out = await dispatchPooled(taskSpec, o);
  if (!out.ok) {
    return { verdict: "PASS", issues: [], local: true, note: `cloud critic unavailable (${out.reason}) — node --check gate passed; local orchestrator reviews semantics` };
  }
  return parseCriticJson(out.result);
}

/** kind:"critic" spec inside runSubagents — wraps runCriticReview into the legacy agent shape. */
async function runCriticSpec(spec, o, idx) {
  const id = `critic${idx + 1}`;
  const goal = String(spec.goal ?? spec.task ?? "");
  const diff = String(spec.diff ?? spec.unifiedDiff ?? "");
  try { o.emit?.({ subagent: { id, role: "critic", task: truncate(goal, 200), state: "running", note: "started" } }); } catch { /* UI only */ }
  const r = await runCriticReview(goal, diff, o);
  const report = r.verdict === "PASS"
    ? `CRITIC PASS${r.note ? ` (${r.note})` : ""}`
    : `CRITIC FAIL: ${truncate(JSON.stringify(r.issues ?? []), 400)}${r.parseError ? ` — ${r.parseError}` : ""}${r.gate ? ` [gate: ${r.gate}]` : ""}`;
  try { o.emit?.({ subagent: { id, role: "critic", task: truncate(goal, 200), state: r.verdict === "PASS" ? "done" : "failed", note: truncate(report, 200) } }); } catch { /* UI only */ }
  return { id, role: "critic", task: goal, report, toolResults: [], critic: r };
}

/**
 * PATCH 3 (V6) entry point — spec TASK 3: runSubagents(specs, ctx).
 * Legacy task shapes take the UNCHANGED V5.14.7 path. V6 specs ({kind:"scout"|"critic"})
 * run concurrently via Promise.allSettled alongside any legacy tasks; depth must be 1.
 */
async function runSubagents(tasks, opts = {}) {
  if (typeof tasks === "string") { try { tasks = JSON.parse(tasks); } catch { tasks = []; } }
  const list = (Array.isArray(tasks) ? tasks : []).filter((t) => t && (t.task || t.kind === "scout" || t.kind === "critic"));
  const v6 = list.filter((t) => t.kind === "scout" || t.kind === "critic");
  if (!v6.length) return runLegacy(list, opts); // pure-legacy call: V5.14.7 behavior byte-for-byte
  for (const t of v6) {
    const d = Number(t.depth ?? WORKER_DEPTH);
    if (d !== WORKER_DEPTH) {
      return { ok: false, error: `Worker depth must be ${WORKER_DEPTH} — sub-agents cannot spawn sub-agents (got depth ${d}).` };
    }
  }
  const o = normalizeOpts(opts);
  const legacy = list.filter((t) => t.kind !== "scout" && t.kind !== "critic");
  const v6Jobs = v6.map((t, i) => (t.kind === "scout" ? runScout(t, o, i) : runCriticSpec(t, o, i)));
  const legacyPromise = legacy.length ? runLegacy(legacy, opts) : Promise.resolve(null);
  const [legacyRes, v6Settled] = await Promise.all([legacyPromise, Promise.allSettled(v6Jobs)]);
  const v6Agents = v6Settled.map((r, i) => (r.status === "fulfilled" ? r.value : {
    id: v6[i].kind === "scout" ? `scout${i + 1}` : `critic${i + 1}`,
    role: v6[i].kind, task: String(v6[i].task ?? v6[i].goal ?? ""), report: "", toolResults: [],
    failed: String(r.reason?.message ?? r.reason),
  }));
  const agents = [...(legacyRes?.agents ?? []), ...v6Agents]
    .map((a) => (a && typeof a.report === "string" ? { ...a, report: stripToolXml(a.report) } : a));
  if (legacyRes && !legacyRes.ok) {
    agents.unshift({ id: "legacy", role: "legacy", task: "", report: "", toolResults: [], failed: String(legacyRes.error) });
  }
  return { ok: true, agents };
}

module.exports = { runSubagents, runCriticReview, digest, contractOf, ROLES, WORKER_EXCLUDED, truncateDeep, SCOUT_MAX_CHARS, WORKER_DEPTH, wrapPowerShell, pinToolArgs, localEntryFor, stripToolXml };
