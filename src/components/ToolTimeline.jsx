import React, { useEffect, useRef, useState } from "react";
import { buildSteps, planFromTools, toolActivityLabel, totalDurationMs } from "../activity.mjs";

/** Small status icon: circle + check when done, animated ring while running, empty circle when pending. */
export function StatusGlyph({ status }) {
  if (status === "done" || status === "verified") {
    return (
      <span className="ag ag-done" aria-label="done">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.6 8.4l3 3 5.8-6.8" /></svg>
      </span>
    );
  }
  if (status === "running") return <span className="ag ag-run" aria-label="in progress" />;
  if (status === "failed") {
    return (
      <span className="ag ag-fail" aria-label="failed">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.6 4.6l6.8 6.8M11.4 4.6l-6.8 6.8" /></svg>
      </span>
    );
  }
  if (status === "paused") return <span className="ag ag-pause" aria-label="paused">❚❚</span>;
  return <span className="ag ag-pending" aria-label="pending" />;
}

function useNow(active) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/** One compact status line: spinner/check + label + live seconds (+ optional trailing chevron). */
export function ActivityLine({ tool, note, state = "running", trailing = null, className = "" }) {
  const active = Boolean(tool && (tool.state === "running" || tool.state === "asked"));
  const now = useNow(active);
  const startRef = useRef(Date.now());
  const shown = active ? "running" : state;
  const label = active
    ? toolActivityLabel(tool)
    : (note || (shown === "failed" ? "Failed" : shown === "paused" ? "Paused" : shown === "done" ? "Done" : "Working"));
  const startedAt = Number(tool?.startedAt) || startRef.current;
  const secs = active ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0;
  return (
    <span className={`act-line act-${shown}${className ? ` ${className}` : ""}`}>
      <StatusGlyph status={shown} />
      <span className="act-line-label" title={label}>{label}</span>
      {active ? <span className="act-el">{secs}s</span> : null}
      {trailing}
    </span>
  );
}

/** Per-message agent activity: short checklist + one live status line (click for details). */
export function ToolTimeline({ tools = [], renderTool, forceOpen = false }) {
  const [openState, setOpen] = useState(false);
  const open = openState || forceOpen;
  if (!tools.length) return null;

  const plan = planFromTools(tools);
  const steps = buildSteps(tools);
  const rows = plan.length ? plan : steps;
  const active = [...tools].reverse().find((t) => t.state === "running" || t.state === "asked") || null;
  const failed = tools.some((t) => t.state === "denied" || (t.state === "done" && t.result && t.result.ok === false));
  const running = Boolean(active);
  const state = running ? "running" : failed ? "failed" : "done";
  const totalSecs = Math.round(totalDurationMs(tools) / 1000);
  const single = !plan.length && steps.length === 1 ? steps[0].title : "";
  const doneNote = failed ? "Finished with errors" : (single || (totalSecs > 0 ? `Done in ${totalSecs}s` : "Done"));
  const showList = rows.length > 1 || plan.length > 0;

  return (
    <div className="tool-timeline">
      {showList ? (
        <div className="act-list">
          {rows.map((row) => (
            <div key={row.id} className={`act-row act-${row.status}`}>
              <StatusGlyph status={row.status} />
              <span className="act-title" title={row.title}>{row.title}</span>
            </div>
          ))}
        </div>
      ) : null}
      <button type="button" className={`tt-head act-head act-${state}`} onClick={() => setOpen((v) => !v)} aria-expanded={open} title="Click for tool details">
        <ActivityLine
          tool={active}
          note={doneNote}
          state={state}
          className="act-head-line"
          trailing={<span className={`tt-chev${open ? " open" : ""}`} aria-hidden="true">›</span>}
        />
      </button>
      {open ? (
        <div className="tt-body">
          {tools.map((t, i) => (renderTool ? renderTool(t, i) : <div key={i} className="tt-item">{t.name}</div>))}
        </div>
      ) : null}
    </div>
  );
}
