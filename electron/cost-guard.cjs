"use strict";

function loopback(host) {
  const h = String(host ?? "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}
function isDefinitelyLocal(entry) {
  if (entry?.costTier === "local") return true;
  // Legacy auto-detection is deliberately narrow: localhost alone may be OmniRoute,
  // LiteLLM, or another proxy that forwards to a billable cloud provider.
  try {
    const u = new URL(String(entry?.url ?? ""));
    return loopback(u.hostname) && u.port === "8080";
  } catch { return false; }
}
function isExplicitlyFree(entry) {
  if (entry?.costTier === "free") return true;
  return /:free(?:$|\/)/i.test(String(entry?.model ?? ""));
}
function filterZeroCost(entries = []) {
  return (Array.isArray(entries) ? entries : []).filter((entry) => isDefinitelyLocal(entry) || isExplicitlyFree(entry));
}
function explainBlocked(entries = []) {
  const names = (Array.isArray(entries) ? entries : []).map((entry) => entry?.name || entry?.model || "unnamed");
  return `Zero-spend mode blocked ${names.join(", ") || "the selected model"}: it is not confirmed local or free-tier. In Models, mark a genuinely free endpoint/model as Free tier, or choose a local model. Never mark a paid model free.`;
}
module.exports = { isDefinitelyLocal, isExplicitlyFree, filterZeroCost, explainBlocked };
