// Progress pipeline helpers: map engine tool events into concise progress steps
// without polluting the chat transcript during a run.

export function emptyProgress() {
  return {
    steps: [],
    status: "",
    startedAt: 0,
    running: false,
  };
}

export function stepKindForTool(name = "") {
  const n = String(name || "").toLowerCase();
  if (/read|list|glob|grep|search|find|fetch|web/.test(n)) return "read";
  if (/edit|write|patch|create|delete|rm|rename|mv/.test(n)) return "edit";
  if (/run|shell|exec|bash|cmd|powershell|terminal|command|test/.test(n)) return "run";
  return "think";
}

export function stepVerbForTool(name = "") {
  const n = String(name || "").toLowerCase();
  if (n.includes("read")) return "Read";
  if (n.includes("grep") || n.includes("search")) return "Searched";
  if (n.includes("list") || n.includes("glob") || n.includes("find")) return "Listed";
  if (n.includes("edit") || n.includes("patch")) return "Edited";
  if (n.includes("write") || n.includes("create")) return "Wrote";
  if (n.includes("run") || n.includes("shell") || n.includes("exec") || n.includes("command")) return "Ran";
  return "Thinking";
}

export function mapToolEventToStep(evt = {}) {
  const tool = evt.tool || evt;
  const name = tool.name || "";
  const args = tool.args || {};
  const id = tool.id || `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const kind = stepKindForTool(name);
  const verb = stepVerbForTool(name);
  const target =
    args.path ||
    args.file ||
    args.pattern ||
    args.query ||
    args.command ||
    args.cmd ||
    args.dir ||
    "";
  let detail = "";
  if (typeof args.added === "number" || typeof args.removed === "number") {
    detail = `${args.added ? `+${args.added}` : ""}${args.added && args.removed ? " " : ""}${args.removed ? `-${args.removed}` : ""}`;
  }
  const outputLine =
    typeof tool.result === "string"
      ? tool.result.split(/\r?\n/).filter(Boolean).slice(-1)[0] || ""
      : tool.result?.stdout
        ? String(tool.result.stdout).split(/\r?\n/).filter(Boolean).slice(-1)[0] || ""
        : "";
  const now = Date.now();
  return {
    id,
    kind,
    verb,
    target: String(target || "").slice(0, 120),
    detail,
    outputLine: String(outputLine || "").slice(0, 160),
    startedAt: tool.startedAt || now,
    endedAt: tool.state === "done" || tool.state === "error" ? now : 0,
  };
}

export function upsertProgressStep(progress, evt) {
  const base = progress || emptyProgress();
  const next = mapToolEventToStep(evt);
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
