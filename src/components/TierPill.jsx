import React from "react";

const TIER_STYLES = {
  local: { bg: "rgba(16, 185, 129, 0.14)", border: "#10b981", color: "#34d399", label: "Local Qwen" },
  cloud: { bg: "rgba(79, 140, 255, 0.14)", border: "#4f8cff", color: "#7aa8ff", label: "Free Cloud" },
  frontier: { bg: "rgba(139, 92, 246, 0.14)", border: "#8b5cf6", color: "#a78bfa", label: "Frontier Web AI" },
};

export function TierPill({ tier }) {
  if (!tier || !tier.id) return null;
  const st = TIER_STYLES[tier.id] || TIER_STYLES.cloud;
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
      <span>{tier.label || st.label}</span>
      {tier.model ? <span style={{ opacity: 0.72, fontWeight: 400 }}>{tier.model}</span> : null}
    </span>
  );
}
