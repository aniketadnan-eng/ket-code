// KetCode V5 — overlay renderer. Task notifications follow the approved reference:
// title top-left, category chip top-right, long depleting progress bar, TIME REMAINING
// with a large timer, one-line description. Buttons per phase:
//   pre     → dismiss / snooze-style (starts-in countdown)
//   run     → Done / Not yet +15 min / Failed
//   expired/nag → same + OVERDUE badge
// User alerts keep the countdown-ring card. Single click on the collapsed circle expands;
// double-click opens Ket Routine at the task. Click-through outside the card.
import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

const ATTR = { workout: ["STR", "var(--danger)"], class: ["COURSE", "var(--blue)"], study: ["INT", "var(--blue)"], review: ["INT", "var(--teal)"], exam: ["EXAM", "var(--danger)"], break: ["REST", "var(--text-faint)"], other: ["TASK", "var(--text-dim)"] };
const QUOTES = [
  "Discipline is choosing between what you want now and what you want most.",
  "You don't have to be extreme. Just consistent.",
  "Small steps every day. That's the whole secret.",
  "The rank you want is built by the reps you do today.",
  "One quest at a time. That's how levels happen.",
  "Future you is watching. Make them proud.",
  "Show up. Especially today.",
  "Motivation is a guest. Discipline lives here.",
  "Hard days build the streak that carries you.",
  "Study now, shine later.",
];
const quoteOf = () => QUOTES[Math.floor(Date.now() / 60000) % QUOTES.length];
const Quote = () => <div className="ov-quote" onClick={(e) => e.stopPropagation()}>{quoteOf()}</div>;

function pad(n, w = 2) { return String(Math.floor(n)).padStart(w, "0"); }
/** hh:mm:ss.cc — reference style, 2-digit hundredths as requested */
function fmtTimer(ms) {
  const t = Math.max(0, ms);
  const h = t / 3600000, m = (t % 3600000) / 60000, s = (t % 60000) / 1000, cc = Math.floor((t % 1000) / 10);
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(cc, 2)}`;
}

function App() {
  const [card, setCard] = useState(null);
  const [tickNow, setTickNow] = useState(null);
  const [collapsed, setCollapsed] = useState(false);
  const [, raf] = useState(0);
  const cardRef = useRef(null);
  const clickTimer = useRef(null);

  useEffect(() => {
    window.overlay.onCard((c) => { setCollapsed(false); setCard(c); });
    window.overlay.onTick((t) => setTickNow(t));
    window.overlay.onCollapsed((c) => setCollapsed(c));
    let alive = true;
    const loop = () => { if (!alive) return; raf((x) => (x + 1) % 1000000); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    return () => { alive = false; };
  }, []);

  function setThrough(on) { window.overlay.setClickThrough(on); }
  function act(payload) { window.overlay.action(payload); }
  /** single click = expand/collapse, double click = open Routine at the task (single is cancelled). */
  function surfaceClick() {
    if (clickTimer.current) { clearTimeout(clickTimer.current); clickTimer.current = null; act({ kind: "openRoutine", taskId: card?.taskId }); return; }
    clickTimer.current = setTimeout(() => { clickTimer.current = null; act({ kind: collapsed ? "expand" : "collapse" }); }, 240);
  }
  const surfaceHandlers = {
    onClick: surfaceClick,
    onDoubleClick: () => { if (clickTimer.current) { clearTimeout(clickTimer.current); clickTimer.current = null; } act({ kind: "openRoutine", taskId: card?.taskId }); },
    onMouseEnter: () => setThrough(false),
    onMouseLeave: () => setThrough(true),
  };
  const noBubble = { onClick: (e) => e.stopPropagation(), onDoubleClick: (e) => e.stopPropagation() };

  if (!card) return null;

  // ---- collapsed: a true circle with a depleting ring + "!" ----
  if (collapsed) {
    const atMs = card.endMs ?? card.atMs ?? Date.now();
    const total = card.durSec ? card.durSec * 1000 : 30 * 60000;
    const remain = Math.max(0, atMs - Date.now());
    const frac = Math.max(0, Math.min(1, remain / total));
    const ring = 2 * Math.PI * 26;
    return (
      <div className="ov-circle" ref={cardRef} {...surfaceHandlers}
        title={`${card.title} — click to expand, double-click to open Routine`}>
        <svg width="60" height="60" viewBox="0 0 60 60">
          <circle cx="30" cy="30" r="26" fill="rgba(13,17,26,.96)" stroke="rgba(255,255,255,.08)" strokeWidth="5" />
          <circle cx="30" cy="30" r="26" fill="none" stroke="var(--teal)" strokeWidth="5" strokeLinecap="round"
            strokeDasharray={ring} strokeDashoffset={ring * (1 - frac)} transform="rotate(-90 30 30)" />
          <text x="30" y="35" textAnchor="middle" fontSize="15" fontWeight="700" fill="#ececec">!</text>
        </svg>
        <span className="ov-circle-label">{card.title.slice(0, 22)}</span>
      </div>
    );
  }

  // ---- power countdown card ----
  if (card.kind === "power") {
    const total = card.sec ?? 60;
    const left = tickNow?.action === card.action ? tickNow.left : total;
    const pct = Math.max(0, Math.min(100, (left / total) * 100));
    return (
      <>
      <div className="ov-card power" ref={cardRef} {...surfaceHandlers}>
        <div className="ov-title" style={{ fontSize: 15 }}>⏻ {card.title ?? card.action} in {left}s</div>
        {card.source ? <div className="ov-desc">{card.source}</div> : null}
        <div className="ov-bar"><i style={{ width: `${pct}%` }}></i></div>
        <div className="ov-btns" {...noBubble}>
          <button className="ov-ghost" onClick={() => act({ kind: "powerCancel" })}>Cancel</button>
        </div>
      </div>
      <Quote />
      </>
    );
  }

  // ---- task cards (pre / run / expired / nag) — Reference 03 layout ----
  if (card.kind === "pre" || card.kind === "run" || card.kind === "expired" || card.kind === "nag") {
    const isTask = card.taskId != null;
    const startMs = card.kind === "pre" ? card.atMs : null;
    const endMs = card.endMs ?? card.atMs ?? Date.now();
    const totalMs = card.durSec ? card.durSec * 1000 : 30 * 60000;
    const overdue = card.kind === "expired" || card.kind === "nag";
    // pre → countdown to start; run → remaining; expired/nag → elapsed since the end
    const remain = card.kind === "pre" ? Math.max(0, startMs - Date.now()) : overdue ? Math.max(0, Date.now() - endMs) : Math.max(0, endMs - Date.now());
    const barFrac = overdue ? 1 : card.kind === "pre" ? 0 : Math.max(0, Math.min(1, remain / totalMs));
    const [attr, color] = ATTR[card.category] ?? ATTR.other;
    const label = card.kind === "pre" ? "STARTS IN" : overdue ? "OVERDUE BY" : "TIME REMAINING";
    return (
      <>
      <div className={`ov-card task${overdue ? " overdue" : ""}`} ref={cardRef} {...surfaceHandlers}>
        <div className="ov-head">
          <div className="ov-title">{card.title}</div>
          <span className="ov-chip" style={{ color, borderColor: color }}>{attr}</span>
        </div>
        <div className="ov-bar big"><i style={{ width: `${barFrac * 100}%` }}></i></div>
        <div className="ov-timer-row">
          <span className={`ov-timer-label${overdue ? " red" : ""}`}>{label}</span>
          <span className={`ov-timer${overdue ? " red" : ""}`}>{fmtTimer(remain)}</span>
        </div>
        {card.body ? <div className="ov-desc">{card.body}</div> : null}
        <div className="ov-btns" {...noBubble}>
          {card.classMode && card.kind === "run" ? <span className="ov-hint" style={{ marginTop: 0 }}>🎓 In class — no action needed</span> :
          card.kind === "pre" && card.alertId
            ? <>
                <button className="ov-ghost" onClick={() => act({ kind: "dismiss", id: card.alertId })}>Dismiss</button>
                <button className="ov-allow" onClick={() => act({ kind: "snooze", id: card.alertId, min: 5 })}>Snooze 5 min</button>
              </>
            : card.kind === "pre"
              ? <button className="ov-ghost" onClick={() => act({ kind: "dismiss", id: null })}>Hide</button>
              : isTask
                ? <>
                    <button className="ov-ghost" onClick={() => act({ kind: "taskFail", taskId: card.taskId })}>Failed</button>
                    <button className="ov-ghost" onClick={() => act({ kind: "taskExtend", taskId: card.taskId, min: 15 })}>Not yet +15 min</button>
                    <button className="ov-allow" onClick={() => act({ kind: "taskDone", taskId: card.taskId })}>Done</button>
                  </>
                : card.alertId
                  ? <>
                      <button className="ov-ghost" onClick={() => act({ kind: "dismiss", id: card.alertId })}>Dismiss</button>
                      <button className="ov-allow" onClick={() => act({ kind: "snooze", id: card.alertId, min: 5 })}>Snooze 5 min</button>
                    </>
                  : <button className="ov-ghost" onClick={() => act({ kind: "dismiss", id: null })}>Dismiss</button>}
        </div>
      </div>
      <Quote />
      </>
    );
  }

  // ---- user alerts (lead / start / missed / welcome) — countdown ring card ----
  const atMs = card.atMs ?? Date.now();
  const remain = Math.max(0, atMs - Date.now());
  const totalWindow = 5 * 60000;
  const frac = Math.max(0, Math.min(1, remain / totalWindow));
  const ring = 2 * Math.PI * 26;
  const mmss = `${pad(remain / 60000)}:${pad((remain % 60000) / 1000)}`;
  const kindLabel = { lead: "coming up", start: "now", missed: "missed", welcome: "welcome back", nag: "still open" }[card.kind] ?? "";
  return (
    <>
    <div className={`ov-card alert${card.kind === "start" && card.strict ? " strict" : card.fullscreen ? " fullscreen" : ""}`} ref={cardRef} {...surfaceHandlers}>
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        <svg width="60" height="60" viewBox="0 0 64 64" className="ov-ring">
          <circle cx="32" cy="32" r="26" fill="none" stroke="rgba(255,255,255,.1)" strokeWidth="6" />
          <circle cx="32" cy="32" r="26" fill="none" stroke="var(--blue)" strokeWidth="6"
            strokeDasharray={ring} strokeDashoffset={ring * (1 - frac)} strokeLinecap="round"
            transform="rotate(-90 32 32)" style={{ transition: "stroke-dashoffset .5s linear" }} />
          <text x="32" y="37" textAnchor="middle" fontSize="13" fill="#ececec">{mmss}</text>
        </svg>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="ov-title">{card.title}</div>
          {card.body ? <div className="ov-sub" style={{ whiteSpace: "pre-wrap" }}>{card.body}</div> : null}
          <div className={`ov-kind${card.kind === "nag" || card.kind === "missed" ? " nag" : ""}`}>{kindLabel}</div>
        </div>
      </div>
      <div className="ov-btns" {...noBubble}>
        <button className="ov-ghost" onClick={() => act({ kind: "dismiss", id: card.alertId })}>Dismiss</button>
        <button className="ov-allow" onClick={() => act({ kind: "snooze", id: card.alertId, min: 5 })}>Snooze 5 min</button>
      </div>
    </div>
    <Quote />
    </>
  );
}

createRoot(document.getElementById("root")).render(<App />);
