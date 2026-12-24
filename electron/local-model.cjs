"use strict";

/**
 * The ONE local-model classifier.
 *
 * Routing (worker/tier choice), context budgeting, vision policy and the provider-sampling
 * policy all read this file, so an entry can never be "local" for one decision and "cloud"
 * for another. `engine/adapters.cjs`, `engine/context.cjs` and `providers.cjs` import from
 * here (leaf module: no requires, so it can never form a cycle).
 */

/** True when a base URL points to localhost, loopback, a private LAN IP, link-local, or *.local. */
function isLocalHost(baseUrl) {
  const raw = String(baseUrl || "").trim();
  if (!raw) return false;
  try {
    const u = new URL(raw.includes("://") ? raw : `http://${raw}`);
    let host = u.hostname.toLowerCase();
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    if (host === "localhost" || host === "::1" || host === "0.0.0.0") return true;
    if (host.endsWith(".local")) return true;
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!m) return false;
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a > 255 || b > 255) return false;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  } catch {
    return false;
  }
}

/** True when the URL is the local inference port (PolyStrata / llama.cpp on :8080). */
function isLocalPortUrl(raw) {
  try {
    const url = new URL(String(raw || "").includes("://") ? String(raw) : `http://${String(raw)}`);
    return url.port === "8080";
  } catch {
    return false;
  }
}

/**
 * Order matters, and the Models settings page documents it:
 *   1. an explicit `local: true|false` on the saved entry always wins;
 *   2. a URL on the local inference port (:8080) is local;
 *   3. a qwen / swift-qwen / qwen4 model NAME counts as local only when the entry has no
 *      URL (the legacy "Local core" default) or its URL is on a local host — a qwen-named
 *      entry on a REMOTE host stays cloud, so an OpenRouter "Qwen" entry is never mistaken
 *      for the user's own box;
 *   4. anything else on a loopback/LAN host is a local PROXY (OmniRoute on :20128 and
 *      friends) and is treated as cloud: it may forward to a paid model, and it must not
 *      receive llama.cpp-only sampling keys.
 */
function isLocalModelEntry(entry) {
  if (!entry) return false;
  if (entry.local === true) return true;
  if (entry.local === false) return false;
  if (isLocalPortUrl(entry.url)) return true;
  const raw = String(entry.url || "").trim();
  if (raw && !isLocalHost(raw)) return false;
  const name = String(entry.name || "").toLowerCase();
  const model = String(entry.model || "").toLowerCase();
  return name === "qwen" || name.includes("qwen") || model.includes("swift-qwen") || model.includes("qwen4");
}

/** The local inference endpoint, defined ONCE. PolyStrata/llama.cpp serve Qwen4 here; the UI
 *  preset, the cloud pool fallback, the keystore seed and the adapter helper all read these. */
const LOCAL_BASE_URL = "http://127.0.0.1:8080/v1";
const DEFAULT_LOCAL_URL = `${LOCAL_BASE_URL}/chat/completions`;
const DEFAULT_LOCAL_MODEL_ID = "swift-qwen4";

/** The entry used when a caller says "run this locally" without naming one. */
const DEFAULT_LOCAL_ENTRY = Object.freeze({
  id: "local-qwen4",
  name: "local Qwen4 (PolyStrata)",
  url: LOCAL_BASE_URL,
  protocol: "openai",
  model: DEFAULT_LOCAL_MODEL_ID,
  apiKey: "",
  local: true,
});

module.exports = {
  isLocalModelEntry, isLocalHost, isLocalPortUrl,
  LOCAL_BASE_URL, DEFAULT_LOCAL_URL, DEFAULT_LOCAL_MODEL_ID, DEFAULT_LOCAL_ENTRY,
};
