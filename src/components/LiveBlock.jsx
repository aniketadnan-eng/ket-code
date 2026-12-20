import React, { useEffect, useState } from "react";
import { KetCat } from "./cat/KetCat.jsx";
import { stepsFromTools, visibleSteps, poseForStep } from "../progress-steps.mjs";
import "./LiveBlock.css";

const ROW_H = 46;

function fmtElapsed(sec) {
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
}

/**
 * The live block: one line per step (real file or command), the Ket cat beside the step in
 * progress, and a quiet "Working 8s" row. It is a view of the progress buffer only; nothing
 * here is ever written into the chat transcript.
 */
export function LiveBlock({ steps = [], running = false, done = false, collapsing = false, startedAt = 0 }) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!running || !startedAt) return undefined;
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const t = setInterval(tick, 500);
    return () => clearInterval(t);
  }, [running, startedAt]);

  const rows = visibleSteps(steps);
  const thinking = rows.length === 0;
  const activeIdx = thinking ? 0 : rows.length - 1;
  const pose = poseForStep(rows[activeIdx], { done });
  const rowCount = thinking ? 1 : rows.length;

  return (
    <div className={`ket-live${done ? " is-done" : ""}${collapsing ? " is-collapsing" : ""}`} aria-live="polite">
      <div className="ket-live-rows" style={{ height: rowCount * ROW_H }}>
        <span className="ket-live-cat" style={{ transform: `translateY(${activeIdx * ROW_H}px)` }}>
          <KetCat pose={pose} size={68} small />
        </span>
        {thinking ? (
          <div className="ket-live-row is-active" style={{ top: 0 }}>
            <div className="ket-live-slot" />
            <div className="ket-live-text"><span className="ket-live-verb">{done ? "Thought" : "Thinking"}</span></div>
          </div>
        ) : rows.map((s, idx) => {
          const isActive = !done && running && idx === activeIdx;
          return (
            <div key={s.id || idx} className={`ket-live-row ${isActive ? "is-active" : "is-finished"}${s.failed ? " is-failed" : ""}`} style={{ top: idx * ROW_H }}>
              <div className="ket-live-slot">
                {!isActive ? <span className="ket-live-tick" aria-hidden="true">{s.failed ? "\u00d7" : "\u2713"}</span> : null}
              </div>
              <div className="ket-live-text">
                <span className="ket-live-verb">{s.verb}</span>
                {s.target ? <span className="ket-live-target" title={s.target}>{s.target}</span> : null}
                {s.detail ? <span className={`ket-live-detail${/^\+/.test(s.detail) ? " has-add" : ""}`}>{s.detail}</span> : null}
                {isActive && s.kind === "run" && s.outputLine ? <div className="ket-live-out">{`\u203a ${s.outputLine}`}</div> : null}
              </div>
            </div>
          );
        })}
      </div>
      <div className="ket-live-status">
        {done ? <span className="ket-live-done">Done</span> : <span className="ket-live-shimmer">Working</span>}
        {running && !done ? <span className="ket-live-timer">{fmtElapsed(elapsed)}</span> : null}
      </div>
    </div>
  );
}

/**
 * Hosts the LiveBlock for one chat. While the turn runs it shows the steps; when the turn ends
 * the cat celebrates for a moment, the block collapses and is then removed from the DOM.
 * `tools` are the in-memory tool records of the running message; they are not rendered anywhere else.
 */
export function LiveSlot({ active, tools, startedAt, failed = false, lingerMs = 1500 }) {
  const [phase, setPhase] = useState(active ? "run" : "gone"); // run | done | collapse | gone
  useEffect(() => {
    if (active) { setPhase("run"); return undefined; }
    if (failed) { setPhase("gone"); return undefined; }
    setPhase((p) => (p === "run" ? "done" : p));
    const t1 = setTimeout(() => setPhase((p) => (p === "done" ? "collapse" : p)), lingerMs);
    const t2 = setTimeout(() => setPhase("gone"), lingerMs + 650);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [active, failed, lingerMs]);
  if (phase === "gone") return null;
  return (
    <div className="bot a" id="live">
      <LiveBlock
        steps={stepsFromTools(tools)}
        running={phase === "run"}
        done={phase === "done" || phase === "collapse"}
        collapsing={phase === "collapse"}
        startedAt={startedAt}
      />
    </div>
  );
}
