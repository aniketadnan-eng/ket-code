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
  const dotColor = running ? "#4f8cff" : hasFail ? "#ef4444" : "#10b981";

  return (
    <div style={{ margin: "6px 0", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 8, background: "rgba(255,255,255,0.02)" }}>
      <button
        type="button"
        onClick={() => setOpenState((v) => !v)}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "6px 10px",
          background: "transparent",
          border: "none",
          color: "#cbd5e1",
          fontSize: 12,
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <span style={{ width: 7, height: 7, borderRadius: "50%", background: dotColor }} />
          <span>{summarizeTools(tools)}</span>
        </span>
        <span style={{ opacity: 0.6, fontSize: 11 }}>{open ? "Hide" : "Details"}</span>
      </button>
      {open ? (
        <div style={{ padding: "4px 8px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
          {tools.map((t, i) => (renderTool ? renderTool(t, i) : <div key={i} style={{ fontSize: 11 }}>{t.name}</div>))}
        </div>
      ) : null}
    </div>
  );
}
