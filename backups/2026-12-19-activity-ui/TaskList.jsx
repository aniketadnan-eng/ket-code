// KetCode V5.14.10 — the live Task List & Loop card, docked above the composer.
// Antigravity-style artifact: goal, progress, phase-grouped steps, worker strip.
// All state logic lives in src/tasklist.mjs (unit tested); this file only renders it.
import React, { useState } from "react";
import { glyph, groups, progress, statusLabel, canResume, isEmpty, workers } from "./tasklist.mjs";

function Pill({ file }) {
  const [copied, setCopied] = useState(false);
  const name = String(file).split(/[\\/]/).pop();
  return (
    <button
      className={`tl-pill${copied ? " ok" : ""}`}
      title={file}
      onClick={() => {
        try { navigator.clipboard?.writeText(file); } catch { /* clipboard blocked */ }
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      }}
    >{copied ? "copied" : name}</button>
  );
}

export function TaskList({ state, running, collapsed, onPause, onResume, onStop, onCollapse, onExpand }) {
  const [openStep, setOpenStep] = useState(null);
  if (isEmpty(state)) return null;
  const p = progress(state);
  const live = workers(state);
  const status = String(state.status).toLowerCase();

  if (collapsed) {
    return (
      <div className="taskcard docked collapsed" data-testid="tasklist">
        <div className="tl-head">
          <span className={`tl-dot tl-${status}`} aria-hidden="true" />
          <div className="tl-goal" title={state.goal || "Current task"}>{state.goal || "Current task"}</div>
          <span className={`tl-badge tl-b-${status}`}>{statusLabel(state)}</span>
          <span className="tl-count">{p.label}</span>
          <button className="tl-btn" title="Expand" onClick={onExpand}>▾</button>
        </div>
      </div>
    );
  }

  // Hermes-style: compact note with inline progress, not a full bar
  const runningNow = live.some((w) => w.status === "running");
  
  return (
    <div className="taskcard compact-note" data-testid="tasklist">
      <div className="tl-head">
        <span className={`tl-dot tl-${status}`} aria-hidden="true" />
        <span className="tl-goal-short" title={state.goal || "Current task"}>
          {state.goal ? (state.goal.length > 50 ? state.goal.slice(0, 48) + "…" : state.goal) : "Task"}
        </span>
        <span className="tl-inline-progress">{p.verified}/{p.total}</span>
        <button className="tl-btn" title="Collapse" onClick={onCollapse}>▴</button>
      </div>
      
      {/* Single-line workers indicator */}
      {runningNow ? (
        <div className="tl-live-note">
          {live.slice(0, 3).map((w) => <span key={w.id} className="tl-spin">⚙</span>)}
          {live.length > 3 ? <span>+{live.length - 3}</span> : null}
        </div>
      ) : null}
      
      {/* Compact actions */}
      <div className="tl-actions">
        {canResume(state) && onResume ? <button className="btn-sm" onClick={onResume}>▶</button> : null}
        {running && onPause ? <button className="btn-sm" onClick={onPause}>⏸</button> : null}
        {running && onStop ? <button className="btn-sm" onClick={onStop}>■</button> : null}
      </div>
    </div>
  );
}
