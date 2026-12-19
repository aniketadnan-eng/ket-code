// KetCode — the live task checklist, docked above the composer.
// State logic lives in src/tasklist.mjs (unit tested); this file only renders it.
import React from "react";
import { groups, progress, statusLabel, canResume, isEmpty, workers } from "./tasklist.mjs";
import { ActivityLine, StatusGlyph } from "./components/ToolTimeline.jsx";

function visualStatus(status) {
  if (status === "verified" || status === "done") return "done";
  if (status === "running") return "running";
  if (status === "failed") return "failed";
  if (status === "paused") return "paused";
  return "pending";
}

export function TaskList({ state, running, activity = null, collapsed, onPause, onResume, onStop, onCollapse, onExpand }) {
  if (isEmpty(state)) return null;
  const p = progress(state);
  const live = workers(state);
  const status = String(state.status).toLowerCase();
  const goal = state.goal || "Task";
  const failed = state.steps.some((step) => step.status === "failed");
  const lineState = activity || state.note || running ? (running ? "running" : failed ? "failed" : "done") : "done";

  if (collapsed) {
    return (
      <div className="taskcard docked collapsed" data-testid="tasklist">
        <div className="tl-head">
          <span className={`tl-dot tl-${status}`} aria-hidden="true" />
          <div className="tl-goal" title={goal}>{goal}</div>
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
        <span className="tl-goal-short" title={goal}>
          {goal.length > 50 ? `${goal.slice(0, 48)}…` : goal}
        </span>
        <span className="tl-inline-progress">{p.verified}/{p.total}</span>
        <button className="tl-btn" title="Collapse" onClick={onCollapse}>▴</button>
      </div>
      <div className="tl-body">
        {groups(state).map((group) => (
          <div key={group.phase} className="tl-group">
            {group.steps.map((step) => {
              const vs = visualStatus(step.status);
              return (
                <div key={step.id} className={`act-row act-${vs}`} title={step.note || ""}>
                  <StatusGlyph status={vs} />
                  <span className="act-title" title={step.title}>{step.title}</span>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {activity || state.note || running ? (
        <div className="tl-now">
          <ActivityLine
            tool={activity && (activity.state === "running" || activity.state === "asked") ? activity : null}
            note={state.note || (running ? "Working" : undefined)}
            state={lineState}
          />
        </div>
      ) : null}
      {live.length ? (
        <div className="tl-live-note">
          {live.slice(0, 3).map((w) => <span key={w.id} className="tl-spin" />)}
          <span>{live.length > 3 ? `+${live.length - 3} helpers` : `${live.length} helper${live.length === 1 ? "" : "s"}`}</span>
        </div>
      ) : null}
      <div className="tl-actions">
        {canResume(state) && onResume ? <button className="btn-sm" title="Resume" onClick={onResume}>▶</button> : null}
        {running && onPause ? <button className="btn-sm" title="Pause" onClick={onPause}>⏸</button> : null}
        {running && onStop ? <button className="btn-sm" title="Stop" onClick={onStop}>■</button> : null}
      </div>
    </div>
  );
}
