// Progress pipeline helpers (pure: no React, no DOM).
//
// Tool calls, thinking and mid-task narration feed a *progress buffer* that drives the
// live block while a task runs. They are never part of the finished transcript: when the
// turn ends the chat keeps only the answer (see doneSummary / compactProgressLog).

const MINUS = "\u2212";

// Tools that are bookkeeping, not work the user needs to watch.
const HIDDEN_TOOLS = new Set(["task_plan", "memory_read", "memory_profile", "memory_write", "load_skill", "summarize_context"]);

const META = {
  read_file: { kind: "read", verb: "Read" },
  list_dir: { kind: "read", verb: "Listed" },
  list_files: { kind: "read", verb: "Listed" },
  glob: { kind: "read", verb: "Found" },
  grep: { kind: "read", verb: "Searched" },
  search_files: { kind: "read", verb: "Searched" },
  study_repo: { kind: "read", verb: "Studied" },
  search_chats: { kind: "read", verb: "Searched chats" },
  web_search: { kind: "read", verb: "Searched the web" },
  news_fetch: { kind: "read", verb: "Read news" },
  web_consult: { kind: "read", verb: "Asked web AI" },
  edit_file: { kind: "edit", verb: "Edited" },
  apply_patch: { kind: "edit", verb: "Edited" },
  write_file: { kind: "edit", verb: "Wrote" },
  run_command: { kind: "run", verb: "Ran" },
  plan_task: { kind: "think", verb: "Planned" },
  spawn_subagents: { kind: "think", verb: "Ran helpers" },
  spawn_subagent: { kind: "think", verb: "Ran helper" },
  computer_use: { kind: "run", verb: "Used computer" },
  clean_laptop: { kind: "run", verb: "Cleaned laptop" },
  pc_maintenance: { kind: "run", verb: "Checked PC" },
};

export function emptyProgress() {
  return { steps: [], status: "", startedAt: 0, running: false };
}

export function isHiddenTool(name) {
  return HIDDEN_TOOLS.has(String(name || ""));
}

export function stepKindForTool(name = "") {
  const n = String(name || "");
  if (META[n]) return META[n].kind;
  const l = n.toLowerCase();
  if (/read|list|glob|grep|search|find|fetch|web/.test(l)) return "read";
  if (/edit|write|patch|create|delete|rename/.test(l)) return "edit";
  if (/run|shell|exec|bash|cmd|command|test/.test(l)) return "run";
  return "think";
}

export function stepVerbForTool(name = "") {
  const n = String(name || "");
  if (META[n]) return META[n].verb;
  return "Used";
}

function oneLine(s, max) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}\u2026` : t;
}

function lastLine(text) {
  const lines = String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}

function targetFor(name, args) {
  const a = args && typeof args === "object" ? args : {};
  if (name === "grep" || name === "search_files") return `"${oneLine(a.pattern ?? a.query ?? "", 60)}"`;
  if (name === "glob") return oneLine(a.pattern ?? "", 70);
  if (name === "run_command") return oneLine(a.command ?? a.cmd ?? "", 90);
  if (name === "web_search" || name === "news_fetch" || name === "search_chats") return `"${oneLine(a.query ?? "", 60)}"`;
  if (name === "web_consult") return oneLine(a.question ?? "", 70);
  if (name === "spawn_subagents") {
    let agents = a.agents;
    if (typeof agents === "string") { try { agents = JSON.parse(agents); } catch { agents = []; } }
    const n = Array.isArray(agents) ? agents.length : 0;
    return n ? `${n} helper${n === 1 ? "" : "s"}` : "";
  }
  if (name === "plan_task") return oneLine(a.goal ?? "", 70);
  return oneLine(a.path ?? a.file ?? a.file_path ?? a.dir ?? a.app ?? a.action ?? "", 90);
}

function detailFor(name, args, result, state) {
  const a = args && typeof args === "object" ? args : {};
  const r = result && typeof result === "object" ? result : null;
  if (name === "edit_file" || name === "write_file" || name === "apply_patch") {
    if (r && (typeof r.added === "number" || typeof r.removed === "number")) {
      const parts = [];
      if (r.added) parts.push(`+${r.added}`);
      if (r.removed) parts.push(`${MINUS}${r.removed}`);
      return parts.join(" ");
    }
    return "";
  }
  if (name === "grep" || name === "search_files") {
    const scope = a.path ?? a.dir ?? "";
    const inc = a.include ? ` (${a.include})` : "";
    const hits = r && Array.isArray(r.hits) ? `${r.hits.length} match${r.hits.length === 1 ? "" : "es"}` : "";
    return [scope && scope !== "." ? `in ${scope}${inc}` : inc.trim(), hits].filter(Boolean).join(" \u00b7 ");
  }
  if (name === "glob") return r && typeof r.count === "number" ? `${r.count} file${r.count === 1 ? "" : "s"}` : "";
  if (name === "read_file") {
    if (r && r.ok && r.start_line && r.end_line && r.total_lines && (r.start_line > 1 || r.end_line < r.total_lines)) return `lines ${r.start_line}\u2013${r.end_line}`;
    return "";
  }
  if (name === "list_dir" || name === "list_files") return r && Array.isArray(r.entries) ? `${r.entries.length} entries` : "";
  if (name === "run_command" && state !== "running" && r) {
    if (r.aborted) return "stopped";
    if (r.timedOut) return "timed out";
    if (r.ok === false && r.exitCode !== undefined && r.exitCode !== null) return `exit ${r.exitCode}`;
  }
  return "";
}

function outputLineFor(name, result) {
  if (name !== "run_command" || !result || typeof result !== "object") return "";
  const out = lastLine(result.stdout) || lastLine(result.stderr) || (result.ok === false ? lastLine(result.error) : "");
  return oneLine(out, 160);
}

/** One tool event / tool record -> one progress step (null for hidden bookkeeping tools). */
export function mapToolEventToStep(evt = {}) {
  const tool = evt.tool || evt;
  const name = tool.name || "";
  if (isHiddenTool(name)) return null;
  const state = tool.state || "";
  const result = tool.result;
  const now = Date.now();
  const failed = state === "denied" || (state === "done" && result && result.ok === false);
  return {
    id: tool.id || `${name}-${now}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    kind: stepKindForTool(name),
    verb: stepVerbForTool(name),
    target: targetFor(name, tool.args),
    detail: detailFor(name, tool.args, result, state),
    outputLine: outputLineFor(name, result),
    state,
    failed: Boolean(failed),
    // Where in the message text this step started, so narration and steps keep their order.
    at: Number.isFinite(tool.at) ? tool.at : (Number.isFinite(evt.at) ? evt.at : 0),
    startedAt: tool.startedAt || now,
    endedAt: state === "done" || state === "error" || state === "denied" ? now : 0,
  };
}

export function upsertProgressStep(progress, evt) {
  const base = progress || emptyProgress();
  const next = mapToolEventToStep(evt);
  if (!next) return base;
  const steps = Array.isArray(base.steps) ? [...base.steps] : [];
  const idx = steps.findIndex((s) => s.id === next.id);
  if (idx >= 0) {
    steps[idx] = {
      ...steps[idx],
      ...next,
      startedAt: steps[idx].startedAt || next.startedAt,
      endedAt: next.endedAt || steps[idx].endedAt,
      at: steps[idx].at || next.at,
      outputLine: next.outputLine || steps[idx].outputLine,
      detail: next.detail || steps[idx].detail,
    };
  } else {
    steps.push(next);
  }
  return { ...base, steps };
}

/** Build the step list for a message's tool records (the progress buffer). */
export function stepsFromTools(tools) {
  const out = [];
  for (const t of Array.isArray(tools) ? tools : []) {
    const s = mapToolEventToStep(t);
    if (s) out.push(s);
  }
  return out;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function countPhrase(n, one, many) {
  return n === 1 ? one : `${n} ${many}`;
}

/**
 * Collapsed one-line summary of a run of steps, in the order the work happened:
 * "Read a file, ran 6 commands", "Searched 3 times, edited 2 files".
 */
export function groupSummary(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const order = [];
  const counts = new Map();
  const bump = (key) => {
    if (!counts.has(key)) { counts.set(key, 0); order.push(key); }
    counts.set(key, counts.get(key) + 1);
  };
  for (const st of list) {
    const n = st?.name || "";
    if (n === "read_file") bump("read");
    else if (n === "grep" || n === "glob" || n === "search_files" || n === "list_dir" || n === "list_files" || n === "study_repo") bump("search");
    else if (n === "edit_file" || n === "write_file" || n === "apply_patch") bump("edit");
    else if (n === "run_command") bump("run");
    else if (n === "web_search" || n === "news_fetch" || n === "web_consult") bump("web");
    else if (n === "spawn_subagents" || n === "spawn_subagent" || n === "plan_task") bump("plan");
    else bump("other");
  }
  const phrase = {
    read: (n) => `read ${countPhrase(n, "a file", "files")}`,
    search: (n) => (n === 1 ? "searched the project" : `searched ${n} times`),
    edit: (n) => `edited ${countPhrase(n, "a file", "files")}`,
    run: (n) => `ran ${countPhrase(n, "a command", "commands")}`,
    web: (n) => (n === 1 ? "searched the web" : `searched the web ${n} times`),
    plan: (n) => (n === 1 ? "planned" : `planned ${n} times`),
    other: (n) => `used ${countPhrase(n, "a tool", "tools")}`,
  };
  const text = order.map((k) => phrase[k](counts.get(k))).join(", ");
  const failed = list.filter((st) => st && st.failed).length;
  const out = text ? text.charAt(0).toUpperCase() + text.slice(1) : "Worked";
  return failed ? `${out} \u00b7 ${failed} failed` : out;
}

/**
 * Interleave the message text with its steps in the order they happened:
 * [{type:"text"}, {type:"tools", steps:[...]}, {type:"text"}, ...]. Consecutive steps with only
 * whitespace between them share one group.
 */
export function buildSegments(text, steps) {
  const t = String(text ?? "");
  const segs = [];
  let cursor = 0;
  let group = null;
  for (const st of Array.isArray(steps) ? steps : []) {
    if (!st) continue;
    const at = Math.min(Math.max(Number(st.at) || 0, cursor), t.length);
    if (at > cursor) {
      const chunk = t.slice(cursor, at);
      if (chunk.trim()) { segs.push({ type: "text", text: chunk }); group = null; }
      cursor = at;
    }
    if (!group) { group = { type: "tools", steps: [] }; segs.push(group); }
    group.steps.push(st);
  }
  if (cursor < t.length) {
    const rest = t.slice(cursor);
    if (rest.trim()) segs.push({ type: "text", text: rest });
  }
  return segs;
}

/** What gets saved on the message instead of full tool records: no output, small. */
export function compactProgressLog(tools) {
  return stepsFromTools(tools).map((st) => ({
    name: st.name,
    kind: st.kind,
    verb: st.verb,
    target: st.target,
    detail: st.detail,
    at: st.at || 0,
    ...(st.failed ? { failed: true } : {}),
  }));
}
