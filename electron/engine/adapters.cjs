"use strict";

const http = require("node:http");
const https = require("node:https");

/**
 * Live Production Adapters for KetCode Engine v2.
 * Binds Engine v2 (`callModel`, `callLocal`, `askWeb`, `onBeforeEdit`)
 * to KetCode's existing providers, Local Qwen (:8080), webconsult, and checkpoints.
 */
function createLiveAdapters({ entries = [], settings, ctx = {}, stores = null, sessionId = "default", signal } = {}) {
  const s = typeof settings?.get === "function" ? settings.get() : settings || {};
  const projectDir = s?.projects?.current || ctx?.projectDir || process.cwd();
  let checkpointTaken = false;
  let lastCheckpointId = null;

  function extractText(val) {
    if (typeof val === "string") return val;
    if (Array.isArray(val)) {
      return val
        .map((p) => (typeof p === "string" ? p : p?.text ?? p?.content ?? ""))
        .filter(Boolean)
        .join("\n");
    }
    if (val && typeof val === "object") return String(val.text ?? val.content ?? "");
    return "";
  }

  function normalizeMessages(messages, systemPrompt) {
    const out = [];
    if (systemPrompt) out.push({ role: "system", content: systemPrompt });
    for (const m of messages || []) {
      if (!m) continue;
      const role = m.role === "tool" ? "user" : m.role;
      const raw = m.role === "tool"
        ? `[tool ${m.name || "result"}]: ${extractText(m.content ?? m.text)}`
        : extractText(m.content ?? m.text);
      if (role === "assistant" && !raw.trim() && (!m.toolCalls || m.toolCalls.length === 0)) {
        continue; // Drop empty assistant bubbles that cause 400s on Turn 2+
      }
      out.push({ role, content: raw });
    }
    return out;
  }

  async function callModel({ messages, systemPrompt, signal: turnSignal, onTextDelta }) {
    const providers = require("../providers.cjs");
    const entry = (Array.isArray(entries) && entries[0]) || {};
    const fullMessages = normalizeMessages(messages, systemPrompt);
    let streamedText = "";
    let streamError = "";

    try {
      const res = await providers.completeWithFallback(
        { ...entry, messages: fullMessages, system: systemPrompt },
        (ev) => {
          if (ev?.error) streamError = String(ev.error);
          const delta = ev?.token ?? ev?.delta ?? ev?.text ?? "";
          if (delta) {
            streamedText += delta;
            if (typeof onTextDelta === "function") onTextDelta(delta);
          }
        },
        { signal: turnSignal || signal }
      );

      const text = String(
        res?.text || res?.content || res?.reply || res?.message?.content || streamedText || ""
      );
      const toolCalls = Array.isArray(res?.toolCalls) ? res.toolCalls : [];
      const errDetail = res?.error || streamError;

      if (!text.trim() && toolCalls.length === 0) {
        const msg = errDetail ? `Error: ${errDetail}` : "Error: Model returned an empty response.";
        if (typeof onTextDelta === "function") onTextDelta(msg);
        return { text: msg, toolCalls: [], error: true, usage: res?.usage || null };
      }

      return { text, toolCalls, usage: res?.usage || null };
    } catch (err) {
      const msg = `Error: ${err?.message || String(err)}`;
      if (typeof onTextDelta === "function") onTextDelta(msg);
      return { text: msg, toolCalls: [], error: true };
    }
  }

  async function callLocal({ prompt, timeoutMs = 8000 } = {}) {
    const localUrl = s?.local?.url || "http://127.0.0.1:8080/v1/chat/completions";
    const body = JSON.stringify({
      model: s?.local?.model || "qwen",
      messages: [{ role: "user", content: String(prompt || "") }],
      temperature: 0.1,
      max_tokens: 256,
    });

    return new Promise((resolve) => {
      try {
        const u = new URL(localUrl);
        const lib = u.protocol === "https:" ? https : http;
        const req = lib.request(
          u,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
            timeout: timeoutMs,
          },
          (res) => {
            let data = "";
            res.on("data", (c) => (data += c));
            res.on("end", () => {
              try {
                const json = JSON.parse(data);
                const text = json?.choices?.[0]?.message?.content || "";
                resolve(text ? { text } : null);
              } catch {
                resolve(null);
              }
            });
          }
        );
        req.on("error", () => resolve(null));
        req.on("timeout", () => {
          req.destroy();
          resolve(null);
        });
        req.write(body);
        req.end();
      } catch {
        resolve(null);
      }
    });
  }

  async function askWeb({ service, question, files, diff, errorTrace, mode } = {}) {
    if (typeof ctx?.askWeb === "function") {
      return ctx.askWeb({ service, question, files, diff, errorTrace, mode });
    }
    if (ctx?.webConsult && typeof ctx.webConsult.ask === "function") {
      return ctx.webConsult.ask({ service, question, files, diff, errorTrace, mode });
    }
    return { ok: false, service, error: "WebConsult service unavailable" };
  }

  async function onBeforeEdit() {
    if (checkpointTaken) return lastCheckpointId;
    checkpointTaken = true;
    try {
      if (stores?.checkpoints && typeof stores.checkpoints.make === "function") {
        const cp = await stores.checkpoints.make(projectDir, sessionId);
        lastCheckpointId = cp?.id || cp || null;
      }
    } catch {
      // best-effort checkpoint
    }
    return lastCheckpointId;
  }

  return {
    callModel,
    callLocal,
    askWeb,
    onBeforeEdit,
    getCheckpointId: () => lastCheckpointId,
  };
}

module.exports = { createLiveAdapters };
