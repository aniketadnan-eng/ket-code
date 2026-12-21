import React, { useEffect, useState } from "react";
import { buildSegments, groupSummary, stepKindForTool } from "../progress-steps.mjs";
import "./Activity.css";

function fmtElapsed(sec) {
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
}

function iconKind(step) {
  const name = String(step?.name || "");
  if (name === "grep" || name === "search_files" || name === "web_search" || name === "search_chats" || name === "web_consult" || name === "news_fetch") return "search";
  if (name === "read_file") return "read";
  if (name === "edit_file" || name === "write_file" || name === "apply_patch") return "edit";
  const k = step?.kind || stepKindForTool(name);
  if (k === "read") return "search";
  return k;
}

function StepIcon({ step }) {
  const k = iconKind(step);
  if (k === "search") {
    return (
      <span className="act-ic act-ic-search" aria-hidden="true">
        <svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.2" /><path d="M10.2 10.2L13.5 13.5" /></svg>
      </span>
    );
  }
  if (k === "read") {
    return (
      <span className="act-ic act-ic-read" aria-hidden="true">
        <svg viewBox="0 0 16 16"><path d="M3 3.5h7l3 3v6H3z" /><path d="M5.5 8h5M5.5 10.3h4" /></svg>
      </span>
    );
  }
  if (k === "edit") {
    return (
      <span className="act-ic act-ic-edit" aria-hidden="true">
        <svg viewBox="0 0 16 16"><path d="M3 13l1-3.2L10.8 3l2.2 2.2L6.2 12z" /><path d="M9.5 4.3l2.2 2.2" /></svg>
      </span>
    );
  }
  if (k === "run") {
    return (
      <span className="act-ic act-ic-run" aria-hidden="true">
        <svg viewBox="0 0 16 16"><path d="M4 5l3.2 3L4 11" /><path d="M8.5 11.2H12" /></svg>
      </span>
    );
  }
  return (
    <span className="act-ic act-ic-think" aria-hidden="true">
      <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="3.4" /></svg>
    </span>
  );
}

function StepRow({ step, active }) {
  const failed = Boolean(step.failed);
  return (
    <div className={`act-row${active ? " is-active" : ""}${failed ? " is-failed" : ""}`}>
      <StepIcon step={step} />
      <span className="act-text">
        <span className="act-verb">{step.verb || "Used"}</span>
        {step.target ? <span className="act-target" title={String(step.target)}>{step.target}</span> : null}
        {step.detail ? <span className={`act-detail${/^\+/.test(String(step.detail)) ? " has-add" : ""}`}>{step.detail}</span> : null}
        {active ? <span className="act-dots" aria-label="in progress"><i /><i /><i /></span> : null}
      </span>
    </div>
  );
}

function StepGroup({ steps, live, forceOpen = null }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (forceOpen !== null) setOpen(Boolean(forceOpen));
  }, [forceOpen]);
  const hasActive = steps.some((s) => s && (s.state === "running" || s.state === "asked"));
  const expanded = live || hasActive || open;
  const summary = groupSummary(steps);
  return (
    <div className={`act-group${expanded ? " is-open" : ""}`}>
      {expanded ? (
        live && hasActive ? null : (
          <button type="button" className="act-summary" aria-expanded="true" onClick={() => setOpen(false)}>
            <span>{summary}</span><span className="act-chev">▾</span>
          </button>
        )
      ) : (
        <button type="button" className="act-summary" aria-expanded="false" onClick={() => setOpen(true)}>
          <span>{summary}</span><span className="act-chev">›</span>
        </button>
      )}
      {expanded ? (
        <div className="act-rows">
          {steps.map((s, j) => (
            <StepRow key={s.id || j} step={s} active={Boolean(live && (s.state === "running" || s.state === "asked"))} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The activity view: a "Working for 9s" header while the turn runs, narration and step rows
 * in the order they happened, and each run of steps folded into one grey summary line after
 * the turn. No cat block.
 */
export function Activity({
  text = "",
  steps = [],
  live = false,
  startedAt = 0,
  renderText = null,
  responseModel = "",
  tierLabel = "",
}) {
  const [now, setNow] = useState(() => Date.now());
  const [showAll, setShowAll] = useState(null);
  useEffect(() => {
    if (!live) return undefined;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [live]);
  const segs = buildSegments(text, steps);
  const hasGroups = segs.some((s) => s.type === "steps");
  const secs = live && startedAt ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0;
  const metaText = [tierLabel, responseModel].filter(Boolean).join(" · ");
  const showMeta = live || (!live && (hasGroups || metaText));
  return (
    <div className={`act${live ? " is-live" : " is-done"}`} aria-live={live ? "polite" : undefined}>
      {showMeta ? (
        <div className="act-head">
          <span>{live ? `Working for ${fmtElapsed(secs)}` : ""}</span>
          <span className="act-head-right">
            {metaText ? <span className="act-model" title={responseModel || tierLabel}>{metaText}</span> : null}
            {!live && hasGroups ? (
              <button
                type="button"
                className="act-toggle"
                onClick={() => setShowAll((prev) => (prev === true ? false : true))}
              >
                {showAll ? "Hide work" : "Show work"}
              </button>
            ) : null}
          </span>
        </div>
      ) : null}
      {segs.map((seg, i) => {
        if (seg.type === "steps") return <StepGroup key={`s-${i}`} steps={seg.steps} live={live} forceOpen={showAll} />;
        if (!String(seg.text || "").trim()) return null;
        if (typeof renderText === "function") return <React.Fragment key={`t-${i}`}>{renderText(seg.text)}</React.Fragment>;
        return <div key={`t-${i}`} className="body md">{seg.text}</div>;
      })}
    </div>
  );
}
