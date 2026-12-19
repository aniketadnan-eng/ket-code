import React, { useState } from "react";

const READ_TOOLS = new Set(["read_file", "list_dir", "grep", "search_files", "list_files"]);
const EDIT_TOOLS = new Set(["edit_file", "write_file", "apply_patch"]);

function summarizeTools(tools) {
  let reads = 0;
  let edits = 0;
  let checks = 0;
  for (const t of tools) {
    if (READ_TOOLS.has(t.name)) reads += 1;
    else if (EDIT_TOOLS.has(t.name)) edits += 1;
    else if (t.name === "run_command") checks += 1;
  }
  const parts = [];
  if (reads) parts.push(`Explored ${reads} file${reads > 1 ? "s" : ""}`);
  if (edits) parts.push(`${edits} edit${edits > 1 ? "s" : ""}`);
  if (checks) parts.push(`${checks} check${checks > 1 ? "s" : ""}`);
  if (!parts.length) parts.push(`${tools.length} tool${tools.length > 1 ? "s" : ""}`);
  return parts.join(" · ");
}

export function ToolTimeline({ tools = [], renderTool, forceOpen = false }) {
  const [openState, setOpen] = useState(false);
  const open = openState || forceOpen;
  if (!tools.length) return null;

  const hasFail = tools.some((t) => t.state === "done" && t.result?.ok === false);
  const running = tools.some((t) => t.state === "running");
  const dotClass = running ? "tt-dot running" : hasFail ? "tt-dot failed" : "tt-dot done";

  return (
    <div className="tool-timeline">
      <button type="button" className="tt-head" onClick={() => setOpenState((v) => !v)}>
        <span className="tt-left">
          <span className={dotClass} />
          <span className="tt-sum">{summarizeTools(tools)}</span>
        </span>
        <span className="tt-toggle">{open ? "Hide" : "Details"}</span>
      </button>
      {open ? (
        <div className="tt-body">
          {tools.map((t, i) => (renderTool ? renderTool(t, i) : <div key={i} className="tt-item">{t.name}</div>))}
        </div>
      ) : null}
    </div>
  );
}
