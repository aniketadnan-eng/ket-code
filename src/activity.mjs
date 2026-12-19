// KetCode — compact agent activity helpers (pure: no React, no DOM).
// Turns real tool events into short checklist rows and one-line status text.

const TOOL_META = {
  read_file: { kind: "read", verb: "Reading" },
  list_dir: { kind: "read", verb: "Listing" },
  grep: { kind: "read", verb: "Searching" },
  search_files: { kind: "read", verb: "Searching" },
  list_files: { kind: "read", verb: "Listing" },
  study_repo: { kind: "read", verb: "Studying" },
  edit_file: { kind: "edit", verb: "Editing" },
  write_file: { kind: "edit", verb: "Writing" },
  apply_patch: { kind: "edit", verb: "Editing" },
  run_command: { kind: "check", verb: "Running" },
  task_plan: { kind: "plan", verb: "Updating plan" },
  plan_task: { kind: "plan", verb: "Planning" },
  web_search: { kind: "web", verb: "Searching the web" },
  web_consult: { kind: "web", verb: "Asking web AI" },
  news_fetch: { kind: "web", verb: "Reading news" },
  spawn_subagents: { kind: "helpers", verb: "Running helpers" },
  spawn_subagent: { kind: "helpers", verb: "Running helper" },
  memory_profile: { kind: "memory", verb: "Checking profile" },
  memory_write: { kind: "memory", verb: "Saving memory" },
  memory_read: { kind: "memory", verb: "Checking memory" },
  search_chats: { kind: "memory", verb: "Searching chats" },
  load_skill: { kind: "other", verb: "Loading skill" },
  summarize_context: { kind: "other", verb: "Summarizing" },
  computer_use: { kind: "other", verb: "Using computer" },
  clean_laptop: { kind: "other", verb: "Cleaning laptop" },
  pc_maintenance: { kind: "other", verb: "Checking PC" },
};

const PATH_TOOLS = new Set(["read_file", "edit_file", "write_file", "apply_patch", "list_dir", "study_repo", "grep"]);

function basename(p) {
  const parts = String(p ?? "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

export function toolVerb(name) {
  return TOOL_META[name]?.verb ?? "Using";
}

export function toolTarget(tool) {
  const name = tool?.name;
  const a = tool?.args ?? {};
  if (name === "spawn_subagents") {
    let agents = a.agents;
    if (typeof agents === "string") { try { agents = JSON.parse(agents); } catch { agents = []; } }
    const n = Array.isArray(agents) ? agents.length : 0;
    return n ? `${n} helper${n === 1 ? "" : "s"}` : "helpers";
  }
  const raw = a.path ?? a.file ?? a.command ?? a.url ?? a.question ?? a.query ?? a.prompt ?? a.title ?? "";
  let s = String(raw).replace(/\s+/g, " ").trim();
  if (PATH_TOOLS.has(name) && s) s = basename(s) || s;
  if (s.length > 44) s = `${s.slice(0, 42)}…`;
  return s;
}

/** Short present-tense line for a running tool, e.g. "Editing app.jsx". */
export function toolActivityLabel(tool) {
  if (!tool) return "Working";
  if (tool.state === "asked") return `Waiting for approval · ${tool.name}`;
  const verb = toolVerb(tool.name);
  const target = toolTarget(tool);
  return target ? `${verb} ${target}` : verb;
}

function visualStatus(tool) {
  if (tool?.state === "running" || tool?.state === "asked") return "running";
  if (tool?.state === "denied") return "failed";
  if (tool?.state === "done") return tool.result && tool.result.ok === false ? "failed" : "done";
  return "pending";
}

function mergeStatus(a, b) {
  if (a === "running" || b === "running") return "running";
  if (a === "failed" || b === "failed") return "failed";
  if (a === "pending" || b === "pending") return "pending";
  return "done";
}

function stepTitle(step) {
  const n = step.count;
  const run = step.status === "running";
  if (step.kind === "read") return run ? (n === 1 ? "Exploring files" : `Exploring ${n} files`) : `Explored ${n} file${n === 1 ? "" : "s"}`;
  if (step.kind === "edit") return run ? (n === 1 ? "Editing files" : `Editing ${n} files`) : `Edited ${n} file${n === 1 ? "" : "s"}`;
  if (step.kind === "check") {
    const target = n === 1 ? toolTarget(step.tools[0]) : "";
    const verb = run ? "Running" : "Ran";
    if (target) return `${verb} ${target}`;
    return `${verb} ${n} command${n === 1 ? "" : "s"}`;
  }
  if (step.kind === "web") return run ? "Searching the web" : "Searched the web";
  if (step.kind === "helpers") return run ? "Running helpers" : "Ran helpers";
  if (step.kind === "plan") return run ? "Planning" : "Planned";
  if (step.kind === "memory") return run ? "Checking memory" : "Checked memory";
  return toolActivityLabel(step.tools[step.tools.length - 1]);
}

/** Group consecutive tool calls into a short checklist (one row per phase). */
export function buildSteps(tools = []) {
  const rows = [];
  for (const tool of tools) {
    if (!tool || tool.name === "task_plan") continue;
    const meta = TOOL_META[tool.name] ?? { kind: "other", verb: "Using" };
    const status = visualStatus(tool);
    const last = rows[rows.length - 1];
    if (last && last.kind === meta.kind && meta.kind !== "other") {
      last.count += 1;
      last.status = mergeStatus(last.status, status);
      last.tools.push(tool);
    } else {
      rows.push({ id: tool.id ?? `step-${rows.length}`, kind: meta.kind, count: 1, status, tools: [tool], title: "" });
    }
  }
  return rows.map((row) => ({ id: row.id, kind: row.kind, status: row.status, title: stepTitle(row) }));
}

function planStatus(raw) {
  const s = String(raw ?? "").toLowerCase();
  if (["done", "verified", "complete", "completed"].includes(s)) return "done";
  if (["in_progress", "running", "active"].includes(s)) return "running";
  if (["failed", "blocked", "error"].includes(s)) return "failed";
  if (s === "paused") return "paused";
  return "pending";
}

function planStep(raw, i) {
  const src = typeof raw === "string" ? { title: raw } : (raw && typeof raw === "object" ? raw : {});
  return {
    id: String(src.id ?? `step-${i + 1}`),
    title: String(src.title ?? src.description ?? `Step ${i + 1}`).slice(0, 180),
    status: planStatus(src.status),
  };
}

/** Rebuild the last task_plan checklist from the tool calls in one message. */
export function planFromTools(tools = []) {
  let steps = [];
  for (const tool of tools) {
    if (!tool || tool.name !== "task_plan") continue;
    const a = tool.args ?? {};
    const r = tool.result && typeof tool.result === "object" ? tool.result : {};
    const action = String(a.action ?? r.action ?? "").toLowerCase();
    const list = Array.isArray(a.tasks) ? a.tasks
      : Array.isArray(a.items) ? a.items
        : Array.isArray(r.tasks) ? r.tasks
          : Array.isArray(r.items) ? r.items : [];
    if (action === "set" || (!action && list.length)) {
      if (list.length) steps = list.map(planStep);
      continue;
    }
    if (action === "update") {
      const id = String(a.id ?? r.id ?? "");
      const title = String(a.title ?? r.title ?? "");
      const status = planStatus(a.status ?? r.status);
      const note = String(a.note ?? r.note ?? "");
      let found = false;
      steps = steps.map((step) => {
        if ((id && step.id === id) || (!id && title && step.title === title)) {
          found = true;
          return { ...step, status, ...(note ? { note } : {}) };
        }
        return step;
      });
      if (!found && (id || title)) {
        steps = [...steps, { id: id || `step-${steps.length + 1}`, title: title || id, status, ...(note ? { note } : {}) }];
      }
      continue;
    }
    if (action === "complete") {
      steps = steps.map((step) => (step.status === "failed" ? step : { ...step, status: "done" }));
      continue;
    }
    if (action === "clear") steps = [];
  }
  const seen = new Set();
  return steps.map((step) => {
    let id = step.id;
    let n = 2;
    while (seen.has(id)) { id = `${step.id}#${n}`; n += 1; }
    seen.add(id);
    return id === step.id ? step : { ...step, id };
  });
}

/** Sum of real tool durations (ms) when the backend reported them. */
export function totalDurationMs(tools = []) {
  let ms = 0;
  for (const tool of tools) {
    const d = Number(tool?.durationMs);
    if (Number.isFinite(d) && d > 0) ms += d;
  }
  return ms;
}
