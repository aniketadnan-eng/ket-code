import React from "react";

const TIER_STYLES = {
  local: { bg: "rgba(16, 185, 129, 0.14)", border: "#10b981", color: "#34d399", label: "Local" },
  cloud: { bg: "rgba(79, 140, 255, 0.14)", border: "#4f8cff", color: "#7aa8ff", label: "Free Cloud" },
  frontier: { bg: "rgba(139, 92, 246, 0.14)", border: "#8b5cf6", color: "#a78bfa", label: "Frontier" },
};

export function TierPill({ tier }) {
  if (!tier) return null;
  const id = typeof tier === "string" ? tier : tier.id;
  if (!id) return null;
  const st = TIER_STYLES[id] || TIER_STYLES.cloud;
  const label = typeof tier === "string" ? st.label : tier.label || st.label;
  const model = typeof tier === "string" ? null : tier.model;
  return (
    <span
      className="ket-tier-pill"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "2px 8px",
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 600,
        background: st.bg,
        border: `1px solid ${st.border}`,
        color: st.color,
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: "50%", background: st.border }} />
      <span>{label}</span>
      {model ? <span style={{ opacity: 0.72, fontWeight: 400 }}>{model}</span> : null}
    </span>
  );
}
