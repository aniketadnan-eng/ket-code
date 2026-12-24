// PATCH 21 - per-session running summary, written in the background by the chat model after a turn.
const KEEP_RECENT = 24;
const MIN_NEW = 4;
const MAX_CHUNK = 40;
const ITEM_CAP = 1500;
const SUMMARY_CAP = 2000;
const busy = new Set();
function toolNote(m) {
  const raw = m && m.tools;
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const parts = [];
  for (const t of list) {
    if (!t || !t.name) continue;
    if (t.name === "web_consult") {
      const svc = t.args && t.args.service ? String(t.args.service) : "a web AI";
      parts.push("asked " + svc + (t.result && t.result.ok === false ? " (failed)" : ""));
    } else parts.push("used " + t.name);
    if (parts.length >= 5) break;
  }
  return parts.length ? "[tools: " + parts.join(", ") + "]" : "";
}
function pickChunk(msgs, upTo, keepRecent = KEEP_RECENT, minNew = MIN_NEW) {
  const list = Array.isArray(msgs) ? msgs : [];
  const from = Math.max(0, Number(upTo) || 0);
  const to = Math.min(list.length - keepRecent, from + MAX_CHUNK);
  if (to - from < minNew) return null;
  const items = [];
  for (let i = from; i < to; i += 1) {
    const m = list[i];
    if (!m || m.r === "tool") continue;
    const text = String(m.text ?? "").trim();
    const note = toolNote(m);
    if (!text && !note) continue;
    items.push({ role: m.r === "u" ? "user" : "assistant", text, note });
  }
  return { from, to, items };
}
function buildSummaryMessages(prevSummary, items) {
  const lines = [];
  if (prevSummary && String(prevSummary).trim()) lines.push("CURRENT SUMMARY:", String(prevSummary).trim(), "");
  lines.push("NEW MESSAGES TO FOLD IN:");
  for (const it of items) {
    const t = it.text.length > ITEM_CAP ? it.text.slice(0, ITEM_CAP) + " ...[cut]" : it.text;
    lines.push((it.role === "user" ? "User: " : "Assistant: ") + (it.note ? it.note + " " : "") + t);
  }
  return [
    { role: "system", text: "You keep a running summary of a conversation between a user and an AI assistant. Update the CURRENT SUMMARY (if there is one) with the NEW MESSAGES. Keep what the user wants, decisions made, names, files, numbers, the answers given, and where the conversation left off. Drop greetings and filler. Plain text, at most 1200 characters. A [tools: ...] marker means the assistant really called that tool or web AI in that message. Never say something did not happen unless the messages say so. Output ONLY the updated summary." },
    { role: "user", text: lines.join("\n") },
  ];
}
function summaryMessage(summary) {
  const s = String(summary ?? "").trim();
  if (!s) return null;
  return { role: "system", text: "[Summary of the earlier part of this conversation - the newest messages follow in full]\n" + s };
}
async function maybeSummarize({ sessionId, session, entry, store, providers, timeoutMs = 90000 }) {
  if (!sessionId || !session || !entry || !store) return { ok: false, skipped: "missing input" };
  if (busy.has(sessionId)) return { ok: false, skipped: "busy" };
  const chunk = pickChunk(session.msgs, session.summaryUpTo);
  if (!chunk) return { ok: false, skipped: "nothing new" };
  busy.add(sessionId);
  try {
    if (!chunk.items.length) { store.setSummary(sessionId, session.summary ?? "", chunk.to); return { ok: true, skipped: "no text" }; }
    const p = providers ?? require("./providers.cjs");
    const ctl = new AbortController();
    // A local entry is often saved with the generic id "qwen" (or none at all). Every other call
    // path resolves that through providers.resolveLocalModel; the summariser must too, or a local
    // model with a probed id (swift-qwen4-35b-a3b-…) 404s and the session never gets a summary.
    const { isLocalModelEntry } = require("./local-model.cjs");
    const isLocal = isLocalModelEntry(entry);
    let model = entry.model;
    if (isLocal && typeof p.resolveLocalModel === "function") {
      try {
        model = await p.resolveLocalModel({ url: entry.url, model: entry.model, protocol: entry.protocol, apiKey: entry.apiKey });
      } catch { /* probe failed: send the saved id as-is */ }
    }
    const res = await p.complete({ url: entry.url, protocol: entry.protocol, model, apiKey: entry.apiKey, local: isLocal, messages: buildSummaryMessages(session.summary, chunk.items), maxTokens: 600 }, { signal: ctl.signal, timeoutMs });
    const text = String(res && res.text != null ? res.text : "").trim();
    if (!text) return { ok: false, reason: "model returned nothing" };
    store.setSummary(sessionId, text.slice(0, SUMMARY_CAP), chunk.to);
    return { ok: true, to: chunk.to };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e).slice(0, 200) };
  } finally {
    busy.delete(sessionId);
  }
}
module.exports = { toolNote, pickChunk, buildSummaryMessages, summaryMessage, maybeSummarize, KEEP_RECENT };
