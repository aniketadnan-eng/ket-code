import React, { useState } from "react";

export function DiffCard({ diff, onRollback }) {
  const [open, setOpen] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  if (!diff || !Array.isArray(diff.files) || diff.files.length === 0) return null;

  const lines = String(diff.patch || "").split("\n");

  return (
    <div className="diffcard">
      <div className="diffcard-head">
        <button type="button" className="diffcard-toggle" onClick={() => setOpen((v) => !v)}>
          {diff.files.length} file{diff.files.length > 1 ? "s" : ""} changed {open ? "▾" : "▸"}
        </button>
        {typeof onRollback === "function" ? (
          <button
            type="button"
            className="diffcard-rollback"
            disabled={rollingBack}
            onClick={async () => {
              setRollingBack(true);
              try {
                await onRollback(diff.checkpointId);
              } finally {
                setRollingBack(false);
              }
            }}
          >
            {rollingBack ? "Rolling back..." : "Rollback"}
          </button>
        ) : null}
      </div>
      {open && diff.patch ? (
        <pre className="diffcard-patch">
          {lines.map((line, i) => {
            const cls = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
            return (
              <div key={i} className={`diff-line ${cls}`}>
                {line}
              </div>
            );
          })}
        </pre>
      ) : null}
    </div>
  );
}
