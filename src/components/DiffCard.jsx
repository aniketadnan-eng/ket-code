import React, { useState } from "react";

export function DiffCard({ diff, onRollback }) {
  const [open, setOpen] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  if (!diff || !Array.isArray(diff.files) || diff.files.length === 0) return null;

  const lines = String(diff.patch || "").split("\n");

  return (
    <div style={{ margin: "8px 0", border: "1px solid rgba(79, 140, 255, 0.3)", borderRadius: 8, background: "rgba(15, 23, 42, 0.55)" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "6px 10px", gap: 8 }}>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          style={{ background: "transparent", border: "none", color: "#e2e8f0", fontSize: 12, fontWeight: 600, cursor: "pointer", padding: 0 }}
        >
          {diff.files.length} file{diff.files.length > 1 ? "s" : ""} changed {open ? "▾" : "▸"}
        </button>
        {typeof onRollback === "function" ? (
          <button
            type="button"
            disabled={rollingBack}
            onClick={async () => {
              setRollingBack(true);
              try {
                await onRollback(diff.checkpointId);
              } finally {
                setRollingBack(false);
              }
            }}
            style={{
              padding: "2px 8px",
              borderRadius: 6,
              fontSize: 11,
              fontWeight: 600,
              background: "rgba(239, 68, 68, 0.15)",
              border: "1px solid rgba(239, 68, 68, 0.45)",
              color: "#fca5a5",
              cursor: "pointer",
            }}
          >
            {rollingBack ? "Rolling back..." : "Rollback"}
          </button>
        ) : null}
      </div>
      {open && diff.patch ? (
        <pre style={{ margin: 0, padding: "8px 10px", fontSize: 11, overflowX: "auto", borderTop: "1px solid rgba(255,255,255,0.08)", lineHeight: 1.45 }}>
          {lines.map((line, i) => {
            const color = line.startsWith("+") ? "#4ade80" : line.startsWith("-") ? "#f87171" : "#94a3b8";
            return (
              <div key={i} style={{ color }}>
                {line}
              </div>
            );
          })}
        </pre>
      ) : null}
    </div>
  );
}
