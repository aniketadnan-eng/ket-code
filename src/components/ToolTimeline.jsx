import React, { useEffect, useRef, useState } from "react";
import { toolActivityLabel } from "../activity.mjs";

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
