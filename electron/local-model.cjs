"use strict";

/** Shared legacy local-model classification used by routing and context budgeting. */
function isLocalModelEntry(entry) {
  if (!entry) return false;
  if (entry.local === true) return true;
  if (entry.local === false) return false;
  try {
    const raw = String(entry.url || "").trim();
    if (raw) {
      const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
      if (url.port === "8080") return true;
    }
  } catch { /* infer from saved model metadata below */ }
  const name = String(entry.name || "").toLowerCase();
  const model = String(entry.model || "").toLowerCase();
  return name === "qwen" || name.includes("qwen") || model.includes("swift-qwen") || model.includes("qwen4");
}

module.exports = { isLocalModelEntry };
