// Progress pipeline helpers (pure: no React, no DOM).
//
// Tool calls, thinking and mid-task narration feed a *progress buffer* that drives the
// live block while a task runs. They are never part of the finished transcript: when the
// turn ends the chat keeps only the answer (see doneSummary / compactProgressLog).

export const MAX_LIVE_STEPS = 4;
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

/** The live block shows the newest few steps; older ones have already scrolled away. */
export function visibleSteps(steps, max = MAX_LIVE_STEPS) {
  const list = Array.isArray(steps) ? steps : [];
  return list.length > max ? list.slice(list.length - max) : list;
}

/** Which cat pose goes with the step in progress. */
export function poseForStep(step, { done = false, failed = false } = {}) {
  if (done) return "happy";
  if (failed) return "idle";
  if (!step) return "think";
  if (step.kind === "edit") return "type";
  if (step.kind === "run") return "run";
  if (step.kind === "read") return "read";
  return "think";
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/**
 * One short line for a run that produced tool work but no answer text,
 * for example "Done \u00b7 edited 3 files \u00b7 ran 2 commands".
 */
export function doneSummary(tools) {
  const list = Array.isArray(tools) ? tools : [];
  const edited = new Set();
  let ran = 0;
  for (const t of list) {
    const ok = t && t.result && t.result.ok !== false && t.state !== "denied";
    if (!ok) continue;
    if (t.name === "edit_file" || t.name === "write_file" || t.name === "apply_patch") edited.add(String(t.args?.path ?? t.args?.file_path ?? t.id ?? edited.size));
    else if (t.name === "run_command") ran += 1;
  }
  const parts = [];
  if (edited.size) parts.push(`edited ${plural(edited.size, "file")}`);
  if (ran) parts.push(`ran ${plural(ran, "command")}`);
  if (!parts.length) {
    const reads = list.filter((t) => t && (t.name === "read_file" || t.name === "grep" || t.name === "glob") && t.result && t.result.ok !== false).length;
    if (reads) parts.push(`looked at ${plural(reads, "item")}`);
  }
  return parts.length ? `Done \u00b7 ${parts.join(" \u00b7 ")}` : "Done";
}

/** What gets stored on the saved message instead of the full tool records: no output, small. */
export function compactProgressLog(tools) {
  return stepsFromTools(tools).map((s) => ({
    verb: s.verb,
    target: s.target,
    detail: s.detail,
    ...(s.failed ? { failed: true } : {}),
  }));
}
