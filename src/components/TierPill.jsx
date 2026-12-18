import React from "react";

const TIER_STYLES = {
  local: { bg: "rgba(143, 184, 160, 0.12)", border: "#4e8c6d", color: "#a5c9b3", label: "Local" },
  cloud: { bg: "rgba(217, 119, 87, 0.12)", border: "#b8613f", color: "#eb9b7d", label: "Free Cloud" },
  frontier: { bg: "rgba(167, 139, 250, 0.12)", border: "#7c5cd6", color: "#b9a5f5", label: "Frontier" },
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
        padding: "2px 9px",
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
