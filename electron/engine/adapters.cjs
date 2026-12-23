"use strict";

const http = require("node:http");
const https = require("node:https");
const { isQuestionEcho } = require("../webconsult.cjs");
const { isLocalModelEntry: isLocalEntry } = require("../local-model.cjs");
const {
  callCloudWithRetry,
  checkToolCallArgs,
  classifyCloudError,
  defaultCloudHealth,
} = require("./cloud-reliability.cjs");

/**
 * Live Production Adapters for KetCode Engine v2.
 * Binds Engine v2 (`callModel`, `callLocal`, `askWeb`, `onBeforeEdit`)
 * to KetCode's existing providers, Local Qwen (:8080), webconsult, and checkpoints.
 *
 * WIRE CONTRACT (must match electron/providers.cjs):
 *   messages: { role: 'system'|'user'|'assistant'|'tool', text, toolCalls?:[{id,name,args}], toolCallId?, toolName? }
 *   tools:    [{ name, description, inputSchema }]
 *   result:   { text, toolCalls: [{ id, name, args }], usage?, error? }
 */
const TRANSIENT_STATUS = new Set([408, 429, 502, 503, 504]);
const DEFAULT_MAX_TOKENS = 2048;
const IMAGE_PROMPT_RULE = 'Describe only what is visible. If something is not visible, say "not visible" instead of guessing.';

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


/** Resolve the tier label for a provider entry; explicit local boolean wins,
 *  legacy entries are inferred (see isLocalEntry). */
function tierForEntry(entry) {
  if (!entry) return "cloud";
  return isLocalEntry(entry) ? "local" : "cloud";
}

/** True when an entry may receive images. Local entries are vision-capable by default;
 *  a cloud entry must be marked supportsVision: true AND the chat must allow cloud images. */
function supportsVision(entry, { allowCloudImages = false } = {}) {
  if (!entry) return false;
  if (entry.supportsVision === false) return false;
  if (isLocalEntry(entry)) return entry.supportsVision !== false;
  return entry.supportsVision === true && allowCloudImages === true;
}

function positiveInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function readContextLimit(obj) {
  if (!obj || typeof obj !== "object") return null;
  const direct = [
    obj.contextTokens, obj.context_tokens, obj.context_length, obj.max_context_length,
    obj.max_model_len, obj.max_model_length, obj.n_ctx, obj.ctx_size,
    obj.meta?.n_ctx, obj.meta?.context_length, obj.default_generation_settings?.n_ctx,
  ];
  for (const v of direct) { const n = positiveInt(v); if (n) return n; }
  return null;
}

function extractContextTokens(json, modelName) {
  if (!json || typeof json !== "object") return null;
  const list = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : null;
  if (list && list.length) {
    const want = String(modelName || "").toLowerCase();
    const hit = (want && list.find((m) => String(m?.id ?? m?.name ?? m?.model ?? "").toLowerCase() === want)) || list[0];
    const n = readContextLimit(hit);
    if (n) return n;
  }
  const direct = readContextLimit(json);
  if (direct) return direct;
  if (json.model_info && typeof json.model_info === "object") {
    for (const v of Object.values(json.model_info)) {
      const n = readContextLimit(v);
      if (n) return n;
    }
  }
  return null;
}

/**
 * Reads the REAL context window from a local server (e.g. llama.cpp / PolyStrata):
 * /v1/models (context_length, max_model_len, meta.n_ctx) and /props (n_ctx).
 * Cloud entries are not probed. Returns null when unavailable so callers can fall back.
 */
const _probeCache = new Map(); // "url|model" -> { value, at, ttlMs }
const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;
const PROBE_FAIL_TTL_MS = 30 * 1000;

async function probeContextTokens(entry, { fetchImpl = globalThis.fetch, timeoutMs = 1500 } = {}) {
  if (!entry) return null;
  const explicit = positiveInt(entry.contextTokens ?? entry.context_tokens);
  if (explicit) return explicit;
  if (!isLocalEntry(entry)) return null;
  if (typeof fetchImpl !== "function") return null;
  const raw = String(entry.url || "").trim();
  if (!raw) return null;
  // Cache successful probes per endpoint+model so we don't hit /v1/models + /props every turn.
  // Only cache the real fetch (tests injecting a fake fetch always get a fresh probe).
  const useCache = fetchImpl === globalThis.fetch;
  const cacheKey = `${raw}|${String(entry.model || "")}`;
  if (useCache) {
    const hit = _probeCache.get(cacheKey);
    if (hit && Date.now() - hit.at < hit.ttlMs) return hit.value;
  }
  let u;
  try { u = new URL(raw.includes("://") ? raw : `http://${raw}`); } catch { return null; }
  const origin = u.origin;
  const cleanPath = u.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/i, "");
  const base = `${origin}${cleanPath}`;
  const hasV1 = /\/v1$/i.test(cleanPath);
  const candidates = [...new Set([
    hasV1 ? `${base}/models` : `${origin}/v1/models`,
    !hasV1 && cleanPath ? `${base}/models` : null,
    `${origin}/props`,
  ].filter(Boolean))];
  for (const url of candidates) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      let res;
      try {
        res = await fetchImpl(url, { method: "GET", signal: ctl.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res || !res.ok) continue;
      const json = await res.json();
      const n = extractContextTokens(json, entry.model);
      if (n) {
        if (useCache) _probeCache.set(cacheKey, { value: n, at: Date.now(), ttlMs: PROBE_CACHE_TTL_MS });
        return n;
      }
    } catch { /* try the next endpoint */ }
  }
  if (useCache) _probeCache.set(cacheKey, { value: null, at: Date.now(), ttlMs: PROBE_FAIL_TTL_MS });
  return null;
}

function createLiveAdapters({ entries = [], settings, ctx = {}, stores = null, sessionId = "default", signal, onEvent = null, allowCloudImages = false, cloudHealth = null, retryDelays = null, sleep = null } = {}) {
  const s = typeof settings?.get === "function" ? settings.get() : settings || {};
  const projectDir = s?.projects?.current || ctx?.projectDir || process.cwd();
  const health = cloudHealth || defaultCloudHealth;
  let checkpointTaken = false;
  let lastCheckpointId = null;

  function extractText(val) {
    if (typeof val === "string") return val;
    if (Array.isArray(val)) {
      return val
        .map((p) => (typeof p === "string" ? p : p?.text ?? p?.content ?? ""))
        .filter((x) => typeof x === "string" && x.length > 0)
        .join("\n");
    }
    if (val && typeof val === "object") return String(val.text ?? val.content ?? "");
    return "";
  }

  function normalizeToolCall(tc, i) {
    if (!tc || typeof tc !== "object") return null;
    const fn = tc.function && typeof tc.function === "object" ? tc.function : null;
    const name = tc.name ?? fn?.name;
    if (!name) return null;
    let args = tc.args ?? tc.arguments ?? fn?.arguments ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args || "{}");
      } catch {
        try {
          const { repairJson } = require("./parse.cjs");
          const repaired = repairJson(args);
          args = repaired !== null && typeof repaired === "object" ? repaired : { _raw: args };
        } catch {
          args = { _raw: args };
        }
      }
    }
    return { id: String(tc.id ?? `call-${i}`), name: String(name), args: args && typeof args === "object" ? args : {} };
  }

  /**
   * Maps engine messages to the protocol-agnostic shape `providers.cjs` serializes.
   * Uses `text` (NOT `content`) — providers body builders read `m.text`.
   */
  function normalizeMessages(messages, systemPrompt) {
    const out = [];
    if (systemPrompt) out.push({ role: "system", text: String(systemPrompt) });
    for (const m of messages || []) {
      if (!m || typeof m !== "object") continue;
      const role = m.role === "tool" ? "tool" : m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user";

      if (role === "tool") {
        const toolCallId = String(m.toolCallId ?? m.tool_call_id ?? m.toolName ?? m.name ?? "tool");
        const toolName = String(m.toolName ?? m.name ?? "tool");
        out.push({
          role: "tool",
          toolCallId,
          toolName,
          text: extractText(m.content ?? m.text),
        });
        continue;
      }

      const text = extractText(m.text ?? m.content);
      const toolCalls = Array.isArray(m.toolCalls) ? m.toolCalls.map(normalizeToolCall).filter(Boolean) : [];
      const images = (Array.isArray(m.images) ? m.images : [])
        .filter((img) => img && img.mime && img.data)
        .map((img) => ({ mime: String(img.mime), data: String(img.data) }));
      const hasImageRule = text.toLowerCase().includes("describe only what is visible");
      const msgText = role === "user" && images.length && !hasImageRule
        ? `${text.trim() ? `${text}\n\n` : ""}${IMAGE_PROMPT_RULE}`
        : text;

      if (role === "system") {
        if (text.trim()) out.push({ role: "system", text });
        continue;
      }
      if (role === "assistant" && !text.trim() && toolCalls.length === 0 && images.length === 0) {
        continue; // Drop empty assistant bubbles that cause 400s on Turn 2+
      }
      const msg = { role, text: msgText };
      if (images.length) msg.images = images;
      if (toolCalls.length) msg.toolCalls = toolCalls;
      out.push(msg);
    }
    return out;
  }

  // Build a caller for one pool of saved-model entries. `callModel` below is the
  // default pool (composer pick + fallback order); `makeCaller([entry])` lets the
  // engine call one role model (Chat, Planner, Coder/Subagent, Local).
  function makeCaller(poolEntries) {
  return async function callModelWithPool({ messages, systemPrompt, systemPromptCloud, tools, signal: turnSignal, onTextDelta, timeoutMs, maxTokens = DEFAULT_MAX_TOKENS, reasoningEffort = "none", onEvent: callEvent } = {}) {
    const providers = require("../providers.cjs");
    const sig = turnSignal || signal;
    // Personal profile/memory/persona blocks go to LOCAL models only. A cloud entry gets the
    // code/project system prompt without them (systemPromptCloud, or a stripped fallback).
    const { stripPersonalContext } = require("./context-files.cjs");
    const baseMessages = normalizeMessages(messages, null);
    const cloudSystemPrompt = systemPromptCloud != null ? String(systemPromptCloud) : stripPersonalContext(systemPrompt || "");

    // HARD WIRE GUARD: never send an empty/absent user message to the network.
    const hasUserText = baseMessages.some(
      (m) => m.role === "user" && (String(m.text ?? "").trim().length > 0 || (m.images?.length ?? 0) > 0)
    );
    if (!hasUserText) {
      const preview = JSON.stringify((messages || []).slice(-3)).slice(0, 300);
      throw new Error(
        `Engine v2 wire guard: refusing to call the provider with no non-empty user message. ` +
          `Received ${(messages || []).length} message(s); last: ${preview}`
      );
    }

    const configuredPool = (Array.isArray(poolEntries) ? poolEntries : []).filter((e) => e && e.url && (e.model || isLocalEntry(e)));
    if (configuredPool.length === 0) {
      return { text: "Error: No model is configured — add one under the model picker.", toolCalls: [], error: true };
    }
    const hasImages = baseMessages.some((m) => (m.images?.length ?? 0) > 0);
    const pool = hasImages
      ? configuredPool.filter((e) => supportsVision(e, { allowCloudImages }))
      : configuredPool;
    if (pool.length === 0) {
      return {
        text: "Error: No vision-capable model is available for this image. Pick a local model (marked vision-capable), or allow this cloud model to read images for this chat.",
        toolCalls: [],
        error: true,
      };
    }

    const toolDefs = Array.isArray(tools) && tools.length ? tools : undefined;
    const maxAttempts = Math.min(pool.length, 8);
    let lastErr = "";
    const attempts = [];
    const fallbacks = [];
    const providerName = (e, idx) => String(e?.name || e?.id || e?.model || `entry-${idx + 1}`);

    for (let i = 0; i < maxAttempts; i += 1) {
      if (sig?.aborted) {
        const err = new Error("aborted");
        err.aborted = true;
        throw err;
      }
      const rawEntry = pool[i];
      let entryModel = rawEntry?.model;
      // Local entries may omit the model (or use a generic alias): resolve it from the
      // cached /v1/models probe, defaulting to "swift-qwen4" when the probe is unavailable.
      if (isLocalEntry(rawEntry) && (!entryModel || entryModel === "qwen" || entryModel === "auto" || entryModel === "swift-qwen4")) {
        entryModel = await providers.resolveLocalModel({
          url: rawEntry.url,
          protocol: rawEntry.protocol || "openai",
          model: entryModel,
          apiKey: rawEntry.apiKey || "",
        });
      }
      const entry = entryModel && entryModel !== rawEntry.model ? { ...rawEntry, model: entryModel } : rawEntry;
      const provider = providerName(entry, i);
      const tier = tierForEntry(entry);
      const nextEntry = pool[i + 1] || null;
      const attemptStarted = Date.now();
      let attemptStreamed = "";
      let streamError = "";
      const makeAttempt = (overrides = {}) => ({
        provider,
        tier,
        requested_model: entry.model,
        returned_model: null,
        max_tokens: maxTokens,
        finish_reason: null,
        http_status: null,
        usage: null,
        duration_ms: Date.now() - attemptStarted,
        ok: false,
        ...overrides,
      });
      const pushFallback = (reason) => {
        if (!nextEntry) return;
        fallbacks.push({
          from_provider: provider,
          from_model: entry.model,
          to_provider: providerName(nextEntry, i + 1),
          to_model: nextEntry.model,
          reason: String(reason || "provider failed").slice(0, 300),
        });
      };

      try {
        const isLocal = isLocalEntry(entry);
        const entrySystem = isLocal ? String(systemPrompt || "") : cloudSystemPrompt;
        const entryMessages = entrySystem
          ? [{ role: "system", text: entrySystem }, ...baseMessages]
          : baseMessages;

        const invokeOnce = (msgs, streamCb) =>
          providers.completeWithFallback(
            {
              url: entry.url,
              protocol: entry.protocol || "openai",
              model: entry.model,
              apiKey: entry.apiKey || "",
              messages: msgs,
              system: entrySystem,
              tools: toolDefs,
              maxTokens,
              sampling: { reasoning_effort: reasoningEffort === "off" ? "none" : reasoningEffort, chat_template_kwargs: { enable_thinking: reasoningEffort !== "off" && reasoningEffort !== "none" } },
            },
            streamCb,
            { signal: sig, timeoutMs: timeoutMs ?? 90000, maxRetries: 0 }
          );

        const streamCb = (ev) => {
          if (ev?.error) streamError = String(ev.error);
          const delta = ev?.token ?? ev?.delta ?? ev?.text ?? "";
          if (delta) {
            attemptStreamed += delta;
            if (typeof onTextDelta === "function") onTextDelta(delta);
          }
        };

        let res;
        if (isLocal || nextEntry) {
          res = await invokeOnce(entryMessages, streamCb);
        } else {
          const retryOpts = { signal: sig };
          if (Array.isArray(retryDelays)) retryOpts.delays = retryDelays;
          if (typeof sleep === "function") retryOpts.sleep = sleep;
          const wrapped = await callCloudWithRetry(
            () => {
              attemptStreamed = "";
              streamError = "";
              return invokeOnce(entryMessages, streamCb);
            },
            retryOpts
          );
          if (wrapped.error && !wrapped.result) {
            throw wrapped.error;
          }
          res = wrapped.result;
        }

        const rawText = String(res?.text || res?.content || res?.reply || res?.message?.content || attemptStreamed || "");
        // Treat a bare "keepalive" (or empty) reply as no content so the engine can fall back.
        let text = /^\s*keepalive\s*$/i.test(rawText) ? "" : rawText;
        let toolCalls = (Array.isArray(res?.toolCalls) ? res.toolCalls : [])
          .map(normalizeToolCall)
          .filter(Boolean);

        // One repair retry if a cloud/local model returned malformed JSON tool-call arguments.
        const argsCheck = checkToolCallArgs(toolCalls);
        if (!argsCheck.valid && !sig?.aborted) {
          const badNames = argsCheck.malformed.map((m) => m.name).join(", ");
          const repairMessages = [
            ...entryMessages,
            {
              role: "user",
              text: `Your previous tool call for (${badNames}) had malformed JSON arguments. Re-emit the tool call with a single valid JSON object for its arguments.`,
            },
          ];
          try {
            const repairedRes = await invokeOnce(repairMessages, () => {});
            const repairedCalls = (Array.isArray(repairedRes?.toolCalls) ? repairedRes.toolCalls : [])
              .map(normalizeToolCall)
              .filter(Boolean);
            const repairedCheck = checkToolCallArgs(repairedCalls);
            if (repairedCheck.valid && repairedCalls.length > 0) {
              toolCalls = repairedCalls;
              const repairedText = String(repairedRes?.text || repairedRes?.content || repairedRes?.reply || "").trim();
              if (repairedText && !/^\s*keepalive\s*$/i.test(repairedText)) text = repairedText;
              res = repairedRes;
            } else if (!text.trim()) {
              lastErr = `Malformed JSON arguments for tool call(s): ${badNames}`;
              if (!isLocal) health.recordFailure(lastErr);
              attempts.push(
                makeAttempt({
                  ok: false,
                  returned_model: String(repairedRes?.model || res?.model || "").trim() || null,
                  finish_reason: repairedRes?.finishReason ?? res?.finishReason ?? null,
                  http_status: repairedRes?.status ?? res?.status ?? null,
                  usage: repairedRes?.usage ?? res?.usage ?? null,
                  duration_ms: Date.now() - attemptStarted,
                  error: lastErr,
                })
              );
              pushFallback(lastErr);
              continue;
            }
          } catch (repairErr) {
            if (repairErr?.aborted || repairErr?.name === "AbortError" || sig?.aborted) throw repairErr;
          }
        }

        const errDetail = res?.error || streamError;
        const responseModel = String(res?.model || res?.raw?.model || "").trim() || null;
        const httpStatus = res?.status ?? res?.httpStatus ?? null;
        const usage = res?.usage ?? null;
        const finishReason = res?.finishReason ?? res?.stop ?? null;

        if (!text.trim() && toolCalls.length === 0) {
          lastErr = errDetail || "Model returned an empty response.";
          if (!isLocal) health.recordFailure(lastErr);
          attempts.push(
            makeAttempt({
              ok: false,
              returned_model: responseModel,
              finish_reason: finishReason,
              http_status: httpStatus,
              usage,
              duration_ms: Date.now() - attemptStarted,
              error: lastErr,
            })
          );
          pushFallback(lastErr);
          continue; // rotate to the next provider entry
        }
        if (res?.error && !text.trim()) {
          lastErr = res.error;
          if (!isLocal) health.recordFailure(lastErr);
          continue;
        }
        if (!isLocal) health.recordSuccess();
        const emitEvent =
          typeof callEvent === "function" ? callEvent : typeof onEvent === "function" ? onEvent : null;
        if (emitEvent) {
          emitEvent({
            tier,
            model: entry.model,
            ...(responseModel ? { responseModel } : {}),
          });
        }
        attempts.push(
          makeAttempt({
            ok: true,
            returned_model: responseModel,
            finish_reason: finishReason,
            http_status: httpStatus,
            usage,
            duration_ms: Date.now() - attemptStarted,
          })
        );
        return {
          text,
          toolCalls,
          usage: res?.usage || null,
          stop: res?.stop || null,
          ...(responseModel ? { model: responseModel } : {}),
          provider,
          tier,
          requestedModel: entry.model,
          httpStatus,
          finishReason,
          attempts,
          ...(fallbacks.length ? { fallbacks } : {}),
        };
      } catch (err) {
        if (err?.aborted || err?.name === "AbortError" || sig?.aborted) throw err;
        // Context-window errors go back to the loop so it can compact and retry once.
        if (require("../compaction.cjs").isContextLengthError(err)) throw err;
        lastErr = err?.message || String(err);
        const status = err?.status ?? null;
        const cls = classifyCloudError(err);
        if (!isLocalEntry(entry) && (cls.retryable || cls.kind === "auth" || !status)) {
          health.recordFailure(lastErr);
        }
        attempts.push(
          makeAttempt({
            ok: false,
            http_status: status,
            duration_ms: Date.now() - attemptStarted,
            error: lastErr,
          })
        );
        pushFallback(lastErr);
        // Try the next provider entry for transient / rate-limit / dead-endpoint errors.
        if (status && status < 500 && status !== 429 && status !== 408) {
          // Auth / bad request on this entry: still try other entries in case the pool is mixed.
          continue;
        }
        if (TRANSIENT_STATUS.has(status)) {
          await new Promise((r) => setTimeout(r, 150));
        }
        continue;
      }
    }

    return {
      text: `Error: ${lastErr || "All provider entries failed"}`,
      toolCalls: [],
      error: true,
      attempts,
      ...(fallbacks.length ? { fallbacks } : {}),
    };
  };
  }
  const callModel = makeCaller(entries);

  async function callLocal({ prompt, timeoutMs = 2500 } = {}) {
    const localUrl = s?.local?.url || "http://127.0.0.1:8080/v1/chat/completions";
    const body = JSON.stringify({
      model: (!s?.local?.model || s.local.model === "qwen" ? "swift-qwen4" : s.local.model),
      messages: [{ role: "user", content: String(prompt || "") }],
      temperature: 0.1,
      max_tokens: 256,
      cache_prompt: true,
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
    const promptParts = [String(question || "")];
    if (errorTrace) promptParts.push(`\nError trace:\n${errorTrace}`);
    if (diff) promptParts.push(`\nGit diff:\n${diff}`);
    for (const f of files || []) {
      if (f && f.path && f.content) promptParts.push(`\n--- ${f.path} ---\n${f.content}`);
    }
    const prompt = promptParts.join("\n");
    const serviceId = service || "gemini";
    const echoError = (label, svc) => `${label} (${svc || serviceId}): the captured reply only repeated the question — no new answer was returned`;
    let lastError = "";

    try {
      if (typeof ctx?.askWeb === "function") {
        const r = await ctx.askWeb({ service: serviceId, question: prompt, files, diff, errorTrace, mode });
        if (r && r.ok !== false) {
          const answer = r.answer || r.text || "";
          if (!isQuestionEcho(answer, prompt)) return { ok: true, service: r.service || serviceId, answer };
          lastError = echoError("web consult", r.service || serviceId);
        } else if (r) lastError = r.error || r.reason || "web consult failed";
      }
      if (ctx?.webPool && typeof ctx.webPool.askText === "function") {
        const r = await ctx.webPool.askText(prompt, { timeoutMs: 10000, serviceId });
        if (r && r.ok !== false && String(r.answer || r.text || "").trim()) {
          const answer = r.answer || r.text || "";
          if (!isQuestionEcho(answer, prompt)) return { ok: true, service: r.service || serviceId, answer };
          lastError = echoError("web pool", r.service || serviceId);
        } else if (r) lastError = r.reason || r.error || "web pool returned no answer";
      }
      if (ctx?.webConsult && typeof ctx.webConsult.ask === "function") {
        const r = await ctx.webConsult.ask(prompt, { serviceId, timeoutMs: 10000 });
        if (r && r.ok !== false && String(r.answer || r.text || "").trim()) {
          const answer = r.answer || r.text || "";
          if (!isQuestionEcho(answer, prompt)) return { ok: true, service: r.service || serviceId, answer };
          lastError = echoError("web consult", r.service || serviceId);
        } else if (r) lastError = r.reason || r.error || "web consult returned no answer";
      }
    } catch (e) {
      return { ok: false, service: serviceId, error: String(e?.message || e) };
    }
    if (lastError) return { ok: false, service: serviceId, error: lastError };
    return { ok: false, service: serviceId, error: "WebConsult service unavailable" };
  }

  async function onBeforeEdit() {
    if (checkpointTaken) return lastCheckpointId;
    checkpointTaken = true;
    try {
      if (stores?.checkpoints && typeof stores.checkpoints.make === "function") {
        const cp = await stores.checkpoints.make(projectDir, sessionId);
        lastCheckpointId = cp?.baseSha || cp?.id || (typeof cp === "string" ? cp : null);
      }
    } catch {
      // best-effort checkpoint — never blocks an edit
    }
    return lastCheckpointId;
  }

  return {
    callModel,
    makeCaller,
    callLocal,
    askWeb,
    onBeforeEdit,
    getCheckpointId: () => lastCheckpointId,
  };
}

module.exports = {
  createLiveAdapters, isLocalHost, isLocalEntry, tierForEntry, supportsVision,
  probeContextTokens, extractContextTokens,
  DEFAULT_MAX_TOKENS,
};
