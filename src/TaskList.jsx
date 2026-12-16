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

  return (
    <div className="taskcard docked" data-testid="tasklist">
      <div className="tl-head">
        <span className={`tl-dot tl-${status}`} aria-hidden="true" />
        <div className="tl-goal" title={state.goal || "Current task"}>{state.goal || "Current task"}</div>
        <span className={`tl-badge tl-b-${status}`}>{statusLabel(state)}</span>
        <button className="tl-btn" title="Collapse" onClick={onCollapse}>▴</button>
      </div>

      <div className="tl-progress" title={`${p.verified} of ${p.total} steps verified`}>
        <div className="tl-bar"><i style={{ width: `${p.pct}%` }} /></div>
        <span className="tl-count">{p.label}</span>
      </div>

      {state.note ? <div className="tl-note">{state.note}</div> : null}

      {live.length > 0 ? (
        <div className="tl-workers" title="Workers running right now">
          {live.map((w) => (
            <span key={w.id} className="tl-worker"><i className="tl-spin" />{w.title}</span>
          ))}
        </div>
      ) : null}

      <div className="tl-body">
        {groups(state).map((g) => (
          <div key={g.phase} className="tl-group">
            <div className="tl-phase">{g.phase}</div>
            {g.steps.map((s) => (
              <div key={s.id} className="tl-row-wrap">
                <button
                  className={`tl-row tl-s-${s.status}`}
                  onClick={() => setOpenStep(openStep === s.id ? null : s.id)}
                  aria-expanded={openStep === s.id}
                >
                  <span className={`tl-glyph${s.status === "running" ? " spin" : ""}`}>{glyph(s.status)}</span>
                  <span className="tl-title">{s.title || "Untitled step"}</span>
                  {Array.isArray(s.files) && s.files.length ? <span className="tl-files-n">{s.files.length}</span> : null}
                </button>
                {openStep === s.id && (
                  <div className="tl-detail">
                    {s.note ? <div className="tl-err">{s.note}</div> : null}
                    {Array.isArray(s.files) && s.files.length
                      ? <div className="tl-pills">{s.files.map((f) => <Pill key={f} file={f} />)}</div>
                      : <div className="tl-dim">No files recorded for this step.</div>}
                  </div>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>

      <div className="tl-actions">
        {canResume(state) && onResume ? <button className="btn tl-act" onClick={onResume}>▶ Resume</button> : null}
        {running && onPause ? <button className="btn tl-act" onClick={onPause}>⏸ Pause</button> : null}
        {running && onStop ? <button className="btn tl-act" onClick={onStop}>■ Stop</button> : null}
        {!running && !canResume(state) ? <span className="tl-dim">Idle</span> : null}
      </div>
    </div>
  );
}
