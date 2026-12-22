import React, { useEffect, useState } from "react";
import { buildSegments, groupSummary } from "../progress-steps.mjs";
import { KetCatHead } from "./cat/KetCat.jsx";
import "./Activity.css";

const ICONS = {
  search: <path d="M10.5 10.5 14 14M7 11.5a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9Z" />,
  read: <path d="M4 2.5h5.5L12.5 5.5v8h-8.5v-11ZM9.5 2.5v3h3" />,
  edit: <path d="M3 13l.7-3L11 2.7l2.3 2.3L6 12.3 3 13Z" />,
  run: <path d="M2.5 4.5l4 3.5-4 3.5M8 12.5h5.5" />,
  think: <path d="M3 4h10M3 8h7M3 12h10" />,
};

function iconKind(step) {
  if (step.name === "grep" || step.name === "glob" || step.name === "search_files" || /web|news/.test(step.name || "")) return "search";
  return ICONS[step.kind] ? step.kind : "think";
}

export function StepIcon({ step }) {
  const k = iconKind(step);
  return (
    <svg className={`act-ico is-${k}`} viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICONS[k]}
    </svg>
  );
}

export function StepRow({ step }) {
  const running = step.state === "running";
  return (
    <div className={`act-row${step.failed ? " is-failed" : ""}${running ? " is-running" : ""}`}>
      <StepIcon step={step} />
      <div className="act-main">
        <span className="act-verb">{step.verb}</span>
        {step.target ? <span className="act-target" title={step.target}>{step.target}</span> : null}
        {step.detail ? <span className={`act-detail${/^\+/.test(step.detail) ? " has-add" : ""}`}>{step.detail}</span> : null}
      </div>
      {running && step.kind === "run" && step.outputLine ? <div className="act-out">{step.outputLine}</div> : null}
    </div>
  );
}

/** A run of steps. While the turn runs the rows are shown; afterwards they fold into one summary line. */
export function ToolGroup({ steps, live }) {
  const [open, setOpen] = useState(false);
  const rows = steps.filter((s) => s.state !== "asked");
  if (!rows.length) return null;
  if (live || open) {
    return (
      <div className="act-group">
        {!live ? (
          <button type="button" className="act-sum is-open" onClick={() => setOpen(false)} aria-expanded="true">
            <span>{groupSummary(rows)}</span><span className="act-chev">{"\u203a"}</span>
          </button>
        ) : null}
        <div className="act-rows">{rows.map((s, i) => <StepRow key={s.id || i} step={s} />)}</div>
      </div>
    );
  }
  return (
    <div className="act-group">
      <button type="button" className={`act-sum${rows.some((s) => s.failed) ? " has-fail" : ""}`} onClick={() => setOpen(true)} aria-expanded="false">
        <span>{groupSummary(rows)}</span><span className="act-chev">{"\u203a"}</span>
      </button>
    </div>
  );
}

function fmtElapsed(sec) {
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
}

export function WorkingHeader({ startedAt }) {
  const [sec, setSec] = useState(0);
  useEffect(() => {
    if (!startedAt) return undefined;
    const tick = () => setSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const t = setInterval(tick, 500);
    return () => clearInterval(t);
  }, [startedAt]);
  return (
    <div className="act-working" aria-live="polite">
      <KetCatHead size={20} className="ket-mark" />
      <span className="act-working-a">Working</span>
      <span className="act-working-b">for {fmtElapsed(sec)}</span>
    </div>
  );
}

/**
 * The reply body: narration and steps in the order they happened.
 * `renderText(text)` turns a text segment into the markdown element.
 */
export function Activity({ text, steps, live, startedAt, renderText = (t) => <span className="body">{t}</span>, responseModel = "", tierLabel = "" }) {
  const segs = buildSegments(text, steps);
  const metaText = [tierLabel, responseModel].filter(Boolean).join(" · ");
  return (
    <div className="act">
      {live ? <WorkingHeader startedAt={startedAt} /> : null}
      {segs.map((seg, i) => (seg.type === "text"
        ? <React.Fragment key={i}>{renderText(seg.text)}</React.Fragment>
        : <ToolGroup key={i} steps={seg.steps} live={live} />))}
      {!live && metaText ? <div className="act-meta">{metaText}</div> : null}
    </div>
  );
}
