import React, { useEffect, useState } from "react";
import { KetCat } from "./cat/KetCat.jsx";
import "./LiveBlock.css";

const POSE_BY_KIND = {
  think: "think",
  read: "read",
  edit: "type",
  run: "run",
};

export function LiveBlock({ progress, done = false }) {
  const steps = Array.isArray(progress?.steps) ? progress.steps : [];
  const running = Boolean(progress?.running);
  const startedAt = progress?.startedAt || 0;
  const status = progress?.status || (running ? "Working" : "");
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!running || !startedAt) return undefined;
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const t = setInterval(tick, 500);
    return () => clearInterval(t);
  }, [running, startedAt]);

  if (!running && !done && steps.length === 0) return null;

  const activeIndex = steps.length > 0 ? steps.length - 1 : 0;
  const activeStep = steps[activeIndex];
  const pose = done ? "happy" : POSE_BY_KIND[activeStep?.kind] || "think";

  return (
    <div className={`ket-live ${done ? "is-done" : ""}`} aria-live="polite">
      <div className="ket-live-rows">
        {steps.length === 0 ? (
          <div className="ket-live-row is-active">
            <div className="ket-live-slot">
              <KetCat pose={pose} size={68} small />
            </div>
            <div className="ket-live-text">
              <span className="ket-live-verb">Thinking</span>
            </div>
          </div>
        ) : (
          steps.map((s, idx) => {
            const isActive = running && idx === activeIndex;
            const isFinished = !isActive;
            return (
              <div key={s.id || idx} className={`ket-live-row ${isActive ? "is-active" : "is-finished"}`}>
                <div className="ket-live-slot">
                  {isActive ? (
                    <KetCat pose={pose} size={68} small />
                  ) : isFinished ? (
                    <span className="ket-live-tick" aria-hidden="true">✓</span>
                  ) : null}
                </div>
                <div className="ket-live-text">
                  <span className="ket-live-verb">{s.verb}</span>
                  {s.target ? <span className="ket-live-target">{s.target}</span> : null}
                  {s.detail ? (
                    <span className="ket-live-detail">{s.detail}</span>
                  ) : null}
                  {isActive && s.kind === "run" && s.outputLine ? (
                    <div className="ket-live-out">{s.outputLine}</div>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </div>
      {running ? (
        <div className="ket-live-status">
          <span className="ket-live-shimmer">{status || "Working"}</span>
          <span className="ket-live-timer">{elapsed}s</span>
        </div>
      ) : null}
    </div>
  );
}
