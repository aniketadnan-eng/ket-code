// KetCode V5 — provider calls. Clean-room client for the three documented public HTTP
// interfaces (OpenAI / Anthropic / Google Gemini). A URL may arrive with or without
// /chat/completions or /v1 — normalised. Errors are surfaced VERBATIM to the UI: real
// status codes, real "connection refused", never a generic message.
const { truncate, uid } = require("./util.cjs");
const { isLocalHost, isLocalPortUrl } = require("./local-model.cjs");
const { stripSpecialTokens, extractToolCallsFromText, ToolCallStreamFilter } = require("./engine/parse.cjs");
const { stripPersonalContext } = require("./engine/context-files.cjs");

/** Strips /chat/completions (and stray trailing slash) to get the base URL. */
function baseUrl(raw) {
  let u = String(raw ?? "").trim().replace(/\/+$/, "");
  u = u.replace(/\/chat\/completions$/, "");
  return u;
}

/** True when the provider URL points at this machine or a LAN host — a locally served model
 *  (e.g. PolyStrata + Qwen4 on http://127.0.0.1:8080/v1), not a paid cloud API. Local engines
 *  are tuned differently, so we apply local sampling defaults instead of cloud ones.
 *  Host classification is shared with routing (electron/local-model.cjs) so an entry is never
 *  tiered "local" by the router and sampled "cloud" by the provider. */
function isLocalEndpoint(url) {
  return isLocalHost(url);
}

// Nucleus sampling tuned for a locally served GGUF engine (PolyStrata + Qwen4-35B-A3B). The
// engine is launched with these values baked in; sending them explicitly guarantees a proxy or
// a differently-configured engine still gets them.
const LOCAL_SAMPLING_DEFAULTS = Object.freeze({ top_p: 0.8, top_k: 20 });
// ket-unified PHASE 2: clean Qwen 4 NON-THINKING chat defaults for the LOCAL PolyStrata
// orchestrator endpoint (127.0.0.1:8080): instant Q&A replies with zero thinking delay
// (enable_thinking false + effort "off" + Qwen 4 non-thinking sampling). The local diff
// reviewer overrides these per-request with its own low-reasoning spec (see agent.cjs).
const POLYSTRATA_SAMPLING = Object.freeze({ temperature: 0.7, top_p: 0.8, top_k: 20, presence_penalty: 1.5, min_p: 0, repetition_penalty: 1, reasoning_effort: "off", chat_template_kwargs: { enable_thinking: false } });
const POLYSTRATA_URL_RE = /127\.0\.0\.1:8080|\[::1\]:8080/;
function isPolyStrata(url) { return POLYSTRATA_URL_RE.test(String(url ?? "")); }
function isOmniRouteEndpoint(url) {
  const raw = String(url ?? "");
  try { return new URL(raw.includes("://") ? raw : `http://${raw}`).port === "20128"; } catch { return /127\.0\.0\.1:20128|localhost:20128/i.test(raw); }
}

// ket-unified FIX 1: "PolyStrata target" = a LOCAL endpoint that is the inference port 8080,
// OR any model explicitly named qwen4 / polystrata ON A LOCAL endpoint (the model-name fallback
// covers localhost/127.0.0.1 hosts bound to a different port). Cloud URLs are NEVER PolyStrata
// targets: OmniRoute (127.0.0.1:20128) is a LOCAL host but a cloud PROXY that 400s on 'top_k',
// and every external cloud URL rejects the llama.cpp-style keys too - both lose the four keys.
const DEFAULT_LOCAL_MODEL = "swift-qwen4";
const POLYSTRATA_MODEL_RE = /swift-qwen4|qwen4|polystrata/i;
function isPolyStrataTarget({ url, model, local } = {}) {
  // An explicit `local` flag on the saved entry outranks URL/shape heuristics: a cloud entry
  // must never receive llama.cpp-only keys, and a local entry on an odd port still gets them.
  if (local === false) return false;
  const localHost = local === true || isLocalEndpoint(String(url ?? ""));
  if (!localHost) return false;
  if (isOmniRouteEndpoint(url)) return false;
  return isPolyStrata(url) || isLocalPortUrl(url) || POLYSTRATA_MODEL_RE.test(String(model ?? ""));
}

// ket-unified FIX 2: Qwen 4 anti-loop sampling. The four dials (temperature, top_p, top_k,
// presence_penalty) are ENFORCED per thinking mode - the caller cannot override them - and the
// caller's chat_template_kwargs.enable_thinking picks the mode. Non-thinking uses
// presence_penalty 1.5; thinking uses 0 to preserve the configured reasoning distribution.
// Other caller fields (reasoning_effort, reasoning_budget_tokens) ride through.
const QWEN4_NON_THINKING = Object.freeze({ temperature: 0.7, top_p: 0.8, top_k: 20, presence_penalty: 1.5, min_p: 0, repetition_penalty: 1 });
const QWEN4_THINKING = Object.freeze({ temperature: 1.0, top_p: 0.95, top_k: 20, presence_penalty: 0, min_p: 0, repetition_penalty: 1 });
function polyStrataSampling(sampling) {
  const caller = sampling && typeof sampling === "object" ? sampling : {};
  const ctk = caller.chat_template_kwargs && typeof caller.chat_template_kwargs === "object" ? caller.chat_template_kwargs : {};
  const thinking = !!ctk.enable_thinking;
  const s = { ...POLYSTRATA_SAMPLING, ...caller, ...(thinking ? QWEN4_THINKING : QWEN4_NON_THINKING) };
  s.chat_template_kwargs = { ...ctk, enable_thinking: thinking };
  if (thinking && s.reasoning_effort === "off") delete s.reasoning_effort;
  return s;
}

// ket-unified FIX 2: with tools disabled (Ask mode) the model has nothing to call, so any
// tool-call markup in the reply is stray noise. Strip well-formed tool blocks and bare tool /
// tool_call tags, leaving surrounding prose intact. Built from char codes so the literal
// markup never appears in source (avoids write-time token corruption).
function stripRawToolCallTags(text) {
  const L = String.fromCharCode(60), R = String.fromCharCode(62), S = String.fromCharCode(47);
  const pairRe = new RegExp(L + "tool" + R + "[\\s\\S]*?" + L + S + "tool" + R, "g");
  const bareRe = new RegExp(L + "\\s*" + S + "?" + "\\s*(?:tool_call|tool)\\s*" + R, "gi");
  return stripSpecialTokens(String(text ?? "").replace(pairRe, "").replace(bareRe, "")).trim();
}

/** Merge extra tool calls into target, skipping exact duplicates (same name + args). */
function mergeToolCalls(target, extra) {
  const seen = new Set((target || []).map((tc) => `${tc.name}|${JSON.stringify(tc.args ?? {})}`));
  for (const tc of extra || []) {
    if (!tc || !tc.name) continue;
    const sig = `${tc.name}|${JSON.stringify(tc.args ?? {})}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    target.push({ id: tc.id ?? uid(tc.name), name: tc.name, args: tc.args ?? {} });
  }
  return target;
}
// Hermes upgrade: cap every single tool result at 12,000 chars so a huge file dump can never
// stall the local context window.
const TOOL_RESULT_MAX_CHARS = 12000;

function hdr(protocol, apiKey) {
  if (protocol === "anthropic") return { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" };
  if (protocol === "gemini") return { "x-goog-api-key": apiKey, "content-type": "application/json" };
  return { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
}

function endpoint({ url, protocol = "openai", apiKey = "", model = "" }, action) {
  const base = baseUrl(url);
  // Anthropic paths live under /v1. A URL that already ends in /v1 must not become /v1/v1.
  const anthropicBase = base.replace(/\/v1$/, "");
  if (action === "models") return { url: protocol === "anthropic" ? `${anthropicBase}/v1/models` : `${base}/models`, headers: hdr(protocol, apiKey) };
  if (protocol === "anthropic") return { url: `${anthropicBase}/v1/messages`, headers: hdr(protocol, apiKey) };
  // V5.14.8: the non-streaming call must use :generateContent. It used the streaming URL, so
  // complete() ran res.json() on an SSE body and every Gemini call that was not streamed failed.
  if (protocol === "gemini") {
    const verb = action === "stream" ? "streamGenerateContent?alt=sse" : "generateContent";
    return { url: `${base}/models/${encodeURIComponent(model)}:${verb}`, headers: hdr(protocol, apiKey) };
  }
  return { url: `${base}/chat/completions`, headers: hdr(protocol, apiKey) };
}

// ---- request body assembly ----------------------------------------------------
// Messages arrive protocol-agnostic:
//   { role: 'system'|'user'|'assistant'|'tool', text?, toolCalls?:[{id,name,args}], toolCallId?, toolName?, images?:[{mime,data}] }
function openaiBody({ model, messages, tools, toolChoice, maxTokens, temperature, stream, sampling }) {
  const msgs = [];
  for (const m of messages) {
    if (m.role === "system") { msgs.push({ role: "system", content: m.text ?? "" }); continue; }
    if (m.role === "tool") {
      msgs.push({ role: "tool", tool_call_id: m.toolCallId ?? m.toolName ?? "tool", content: truncate(m.text ?? "", TOOL_RESULT_MAX_CHARS) || "(no output)" });
      continue;
    }
    // an empty assistant message ("{\"role\":\"assistant\",\"content\":\"\"}") is REJECTED with a
    // 400 by many providers — free API proxies especially — and one such message in the
    // history then kills every later request in the session. Drop them.
    if (m.role === "assistant" && !(m.text ?? "").trim() && !(m.images ?? []).length && !m.toolCalls?.length) continue;
    const content = [];
    if (m.text) content.push({ type: "text", text: m.text });
    for (const img of m.images ?? []) content.push({ type: "image_url", image_url: { url: `data:${img.mime};base64,${img.data}` } });
    if (m.toolCalls?.length) {
      msgs.push({ role: "assistant", content: content.length ? content : null, tool_calls: m.toolCalls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) } })) });
    } else if (content.length) msgs.push({ role: m.role, content });
    else msgs.push({ role: m.role, content: m.text ?? "" });
  }
  const body = { model, messages: msgs, stream };
  if (maxTokens) body.max_tokens = maxTokens;
  if (temperature != null) body.temperature = temperature;
  // local-tuned nucleus sampling (top_k is a llama.cpp/Ollama/vLLM extension, only sent local)
  if (sampling) {
    if (sampling.temperature != null) body.temperature = sampling.temperature; // Hermes: PolyStrata forces temp 1.0 over the caller value
    if (sampling.top_p != null) body.top_p = sampling.top_p;
    if (sampling.top_k != null) body.top_k = sampling.top_k;
    if (sampling.presence_penalty != null) body.presence_penalty = sampling.presence_penalty;
    if (sampling.min_p != null) body.min_p = sampling.min_p;
    if (sampling.repetition_penalty != null) body.repetition_penalty = sampling.repetition_penalty;
    if (sampling.reasoning_effort != null) body.reasoning_effort = sampling.reasoning_effort === "off" ? "none" : sampling.reasoning_effort;
    if (sampling.reasoning_budget_tokens != null) body.reasoning_budget_tokens = sampling.reasoning_budget_tokens;
    if (sampling.chat_template_kwargs != null) body.chat_template_kwargs = sampling.chat_template_kwargs; // ket-unified PHASE 2: per-request thinking toggle (local engines honor it; the cloud strip removes it on non-local endpoints)
    if (sampling.cache_prompt === true) body.cache_prompt = true;
  }
  if (tools?.length) {
    body.tools = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema ?? { type: "object", properties: {} } } }));
    body.tool_choice = toolChoice ?? "auto";
  }
  return body;
}

function anthropicBody({ model, messages, tools, maxTokens, temperature, stream, system, sampling }) {
  const sys = messages.filter((m) => m.role === "system").map((m) => m.text ?? "").join("\n\n") || system || "";
  const msgs = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: m.toolCallId ?? m.toolName, content: truncate(m.text ?? "", TOOL_RESULT_MAX_CHARS) || "(no output)" }] });
      continue;
    }
    // empty assistant content is invalid for Anthropic too — skip instead of failing
    if (m.role === "assistant" && !(m.text ?? "").trim() && !(m.images ?? []).length && !m.toolCalls?.length) continue;
    const content = [];
    if (m.toolCalls?.length) {
      if (m.text) content.push({ type: "text", text: m.text });
      for (const tc of m.toolCalls) content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args ?? {} });
      msgs.push({ role: "assistant", content });
      continue;
    }
    if (m.text) content.push({ type: "text", text: m.text });
    for (const img of m.images ?? []) content.push({ type: "image", source: { type: "base64", media_type: img.mime, data: img.data } });
    msgs.push({ role: m.role, content: content.length ? content : [{ type: "text", text: "" }] });
  }
  const body = { model, max_tokens: maxTokens || 4096, messages: msgs, stream };
  if (sys) body.system = sys;
  if (temperature != null) body.temperature = temperature;
  if (sampling) { // Anthropic supports top_p/top_k (no presence_penalty param)
    if (sampling.top_p != null) body.top_p = sampling.top_p;
    if (sampling.top_k != null) body.top_k = sampling.top_k;
  }
  if (tools?.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema ?? { type: "object", properties: {} } }));
  return body;
}

// `model` and `stream` are intentionally unused: Gemini puts the model id in the URL and
// uses a different endpoint per mode (see endpoint()). They stay in the signature as documentation.
function geminiBody({ model: _model, messages, tools, maxTokens, temperature, stream: _stream, system, sampling }) {
  const sys = messages.filter((m) => m.role === "system").map((m) => m.text ?? "").join("\n\n") || system || "";
  const contents = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      contents.push({ role: "user", parts: [{ functionResponse: { name: m.toolName ?? "tool", response: { result: truncate(m.text ?? "", TOOL_RESULT_MAX_CHARS) || "(no output)" } } }] });
      continue;
    }
    // empty model parts are rejected by Gemini — skip instead of failing
    if (m.role === "assistant" && !(m.text ?? "").trim() && !(m.images ?? []).length && !m.toolCalls?.length) continue;
    const parts = [];
    if (m.text) parts.push({ text: m.text });
    for (const img of m.images ?? []) parts.push({ inline_data: { mime_type: img.mime, data: img.data } });
    if (m.toolCalls?.length) for (const tc of m.toolCalls) parts.push({ functionCall: { name: tc.name, args: tc.args ?? {} } });
    contents.push({ role: m.role === "assistant" ? "model" : "user", parts: parts.length ? parts : [{ text: "" }] });
  }
  const body = { contents, generationConfig: { maxOutputTokens: maxTokens || 4096 } };
  if (sys) body.systemInstruction = { parts: [{ text: sys }] };
  if (temperature != null) body.generationConfig.temperature = temperature;
  if (sampling) { // Gemini generationConfig uses camelCase topP/topK
    if (sampling.top_p != null) body.generationConfig.topP = sampling.top_p;
    if (sampling.top_k != null) body.generationConfig.topK = sampling.top_k;
  }
  if (tools?.length) body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema ?? { type: "object", properties: {} } })) }];
  return body;
}

const PERSONAL_CONTEXT_RE = /<untrusted_user_profile>|--- (?:User Profile|User Persona|User Rules|User Instructions|Long-term memory)\b|Remembered facts from previous sessions/;

/** True only for the local inference port (the local model). Any other endpoint is treated as cloud. */
function isPersonalSafeEndpoint(cfg = {}) {
  if (cfg.local === true) return true;
  try {
    const u = new URL(String(cfg.url || "").includes("://") ? cfg.url : `http://${cfg.url}`);
    const host = u.hostname.toLowerCase();
    const localHost = host === "127.0.0.1" || host === "localhost" || host === "::1";
    return localHost && u.port === "8080";
  } catch {
    return false;
  }
}

/** Network-boundary guard: never send personal profile/memory blocks to a cloud endpoint. */
function sanitizeCloudRequest(cfg) {
  if (!cfg || isPersonalSafeEndpoint(cfg)) return cfg;
  let changed = false;
  let system = cfg.system;
  if (typeof system === "string" && PERSONAL_CONTEXT_RE.test(system)) {
    system = stripPersonalContext(system);
    changed = true;
  }
  let messages = cfg.messages;
  if (Array.isArray(messages)) {
    messages = messages.map((m) => {
      if (!m || typeof m !== "object" || m.role !== "system") return m;
      const txt = String(m.text ?? m.content ?? "");
      if (!PERSONAL_CONTEXT_RE.test(txt)) return m;
      changed = true;
      const clean = stripPersonalContext(txt);
      return { ...m, text: clean, ...(typeof m.content === "string" ? { content: clean } : {}) };
    });
  }
  return changed ? { ...cfg, system, messages } : cfg;
}

const LOCAL_ONLY_KEYS = ["top_k", "min_p", "repetition_penalty", "reasoning_budget_tokens", "chat_template_kwargs", "cache_prompt"];
function requestBody(cfg) {
  cfg = sanitizeCloudRequest(cfg);
  // Omitted protocol means OpenAI-compatible (same default as endpoint() and the body dispatch below);
  // keep that consistent so local requests still get cache_prompt when the caller leaves protocol unset.
  const protocol = cfg.protocol || "openai";
  // Default local requests to the Swift Qwen4 model when the caller did not pick one.
  if (!cfg.model && cfg.local !== false && isLocalEndpoint(cfg.url) && !isOmniRouteEndpoint(cfg.url)) cfg = { ...cfg, model: DEFAULT_LOCAL_MODEL };
  // Only a PolyStrata TARGET (local port 8080, or a qwen4/polystrata model on a local host) keeps the
  // llama.cpp-style keys, with the Qwen 4 anti-loop dials ENFORCED. OmniRoute (127.0.0.1:20128), cloud
  // proxies and external URLs lose them from a COPY (the caller's cfg is never mutated).
  let sampling = cfg.sampling;
  const polyStrataTarget = isPolyStrataTarget({ url: cfg.url, model: cfg.model, local: cfg.local });
  if (polyStrataTarget) {
    const requestedEffort = String(sampling?.reasoning_effort ?? "").toLowerCase();
    const explicitCtk = sampling?.chat_template_kwargs && typeof sampling.chat_template_kwargs === "object"
      ? sampling.chat_template_kwargs
      : null;
    const effortDisablesThinking = requestedEffort === "off" || requestedEffort === "none";
    const explicitThinkingOff = explicitCtk && explicitCtk.enable_thinking === false && !requestedEffort;
    const explicitThinkingOn = explicitCtk && explicitCtk.enable_thinking === true;
    // Thinking is opt-in: local tool/chat steps default to reasoning_effort "none" +
    // enable_thinking false; explicit low/medium/high/xhigh (or enable_thinking:true) turns it on.
    const effectiveEffort = effortDisablesThinking || explicitThinkingOff
      ? "none"
      : requestedEffort || (explicitThinkingOn ? "low" : "none");
    const enableThinking = explicitThinkingOn
      ? !effortDisablesThinking
      : !effortDisablesThinking && !explicitThinkingOff && effectiveEffort !== "off" && effectiveEffort !== "none";
    const baseSampling = {
      ...(sampling || {}),
      chat_template_kwargs: { ...(sampling?.chat_template_kwargs || {}), enable_thinking: enableThinking },
      reasoning_effort: effectiveEffort,
    };
    sampling = { ...polyStrataSampling(baseSampling), cache_prompt: true };
    if (protocol !== "openai") { delete sampling.reasoning_effort; delete sampling.reasoning_budget_tokens; delete sampling.cache_prompt; }
  } else {
    const localEndpoint = cfg.local !== false && isLocalEndpoint(cfg.url);
    const localInferenceEndpoint = localEndpoint && !isOmniRouteEndpoint(cfg.url);
    if (localInferenceEndpoint) sampling = { ...LOCAL_SAMPLING_DEFAULTS, ...sampling };
    if (sampling) {
      sampling = { ...sampling };
      // Keep local sampler policy narrow: generic local engines still get top_p and an
      // explicit effort, but only PolyStrata targets accept llama.cpp/Qwen extension keys.
      for (const k of LOCAL_ONLY_KEYS) delete sampling[k];
      if (!localInferenceEndpoint) delete sampling.reasoning_effort;
    }
    if (localInferenceEndpoint && protocol === "openai") {
      sampling = { ...(sampling || {}), cache_prompt: true };
    }
  }
  const tools = Array.isArray(cfg.tools) && cfg.tools.length > 1
    ? [...cfg.tools].sort((a, b) => String(a?.name ?? "").localeCompare(String(b?.name ?? "")))
    : cfg.tools;
  // Never silently inflate max_tokens for thinking: respect the caller's budget.
  const maxTokens = cfg.maxTokens;
  const c = (sampling === cfg.sampling && tools === cfg.tools && maxTokens === cfg.maxTokens) ? cfg : { ...cfg, sampling, tools, maxTokens };
  if (protocol === "anthropic") return anthropicBody(c);
  if (protocol === "gemini") return geminiBody(c);
  return openaiBody(c);
}

// ---- response parsing ---------------------------------------------------------
/** Normalises a full (non-streaming) response to { text, toolCalls:[{id,name,args}] }. */
function parseResponse(protocol, data) {
  if (protocol === "anthropic") {
    const text = (data.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
    const toolCalls = (data.content ?? []).filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} }));
    const stop = data.stop_reason === "max_tokens" ? "length" : undefined;
    return {
      text,
      toolCalls,
      stop,
      finishReason: data.stop_reason || undefined,
      model: data.model || undefined,
      usage: data.usage || undefined,
    };
  }
  if (protocol === "gemini") {
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const text = parts.filter((p) => p.text).map((p) => p.text).join("");
    const toolCalls = parts.filter((p) => p.functionCall).map((p, i) => ({ id: `call-${i}`, name: p.functionCall.name, args: p.functionCall.args ?? {} }));
    const stop = data.candidates?.[0]?.finishReason === "MAX_TOKENS" ? "length" : undefined;
    return {
      text,
      toolCalls,
      ...(stop ? { stop } : {}),
      finishReason: data.candidates?.[0]?.finishReason || undefined,
      model: data.modelVersion || data.model || undefined,
      usage: data.usageMetadata || undefined,
    };
  }
  const msg = data.choices?.[0]?.message ?? {};
  let args = msg.tool_calls ?? [];
  // some OpenAI-compatible servers return arguments as an object instead of a string
  const toolCalls = args.map((tc, i) => {
    let parsed = {};
    if (typeof tc.function?.arguments === "string") { try { parsed = JSON.parse(tc.function.arguments || "{}"); } catch { parsed = { _raw: tc.function.arguments }; } }
    else if (tc.function?.arguments && typeof tc.function.arguments === "object") parsed = tc.function.arguments;
    return { id: tc.id ?? `call-${i}`, name: tc.function?.name, args: parsed };
  }).filter((tc) => tc.name);
  const reasoning = msg.reasoning_content ?? msg.reasoning ?? undefined;
  // free proxies sometimes emit ONLY reasoning_content (the answer never lands in content)
  // — surface it instead of showing "returned an empty reply"
  const content = msg.content ?? "";
  const text = content || (reasoning && String(reasoning).trim() ? reasoning : "");
  return {
    text,
    toolCalls,
    stop: data.choices?.[0]?.finish_reason === "length" ? "length" : undefined,
    finishReason: data.choices?.[0]?.finish_reason || undefined,
    reasoning,
    model: data.model || undefined,
    usage: data.usage || undefined,
  };
}

/** Parses one SSE data payload; returns { text?, toolCalls? } or null for keep-alives. */
function parseStreamEvent(protocol, evt) {
  if (protocol === "anthropic") {
    if (evt.type === "content_block_start" && evt.content_block?.type === "tool_use") return { toolCallStart: { id: evt.content_block.id, name: evt.content_block.name, index: evt.index } };
    if (evt.type === "content_block_delta") {
      if (evt.delta?.type === "text_delta") return { text: evt.delta.text ?? "" };
      if (evt.delta?.type === "input_json_delta") return { toolArgsDelta: evt.delta.partial_json ?? "", index: evt.index };
    }
    if (evt.type === "message_delta" && evt.delta?.stop_reason === "max_tokens") return { stop: "length" };
    return null;
  }
  if (protocol === "gemini") {
    const parts = evt.candidates?.[0]?.content?.parts ?? [];
    const out = {};
    for (const p of parts) {
      if (p.text) out.text = (out.text ?? "") + p.text;
      if (p.functionCall) (out.toolCalls ??= []).push({ id: `call-${(out.toolCalls?.length ?? 0)}`, name: p.functionCall.name, args: p.functionCall.args ?? {} });
    }
    if (evt.candidates?.[0]?.finishReason === "MAX_TOKENS") out.stop = "length";
    return Object.keys(out).length ? out : null;
  }
  const delta = evt.choices?.[0]?.delta ?? {};
  const out = {};
  if (delta.content) out.text = delta.content;
  if (delta.reasoning_content || delta.reasoning) out.reasoning = delta.reasoning_content ?? delta.reasoning;
  if (delta.tool_calls) {
    for (const tc of delta.tool_calls) {
      const i = tc.index ?? 0;
      (out.toolDeltas ??= [])[i] ??= { index: i, id: undefined, name: "", args: "" };
      if (tc.id) out.toolDeltas[i].id = tc.id;
      if (tc.function?.name) out.toolDeltas[i].name += tc.function.name;
      if (tc.function?.arguments) out.toolDeltas[i].args += tc.function.arguments;
    }
  }
  if (evt.choices?.[0]?.finish_reason === "length") out.stop = "length";
  return Object.keys(out).length ? out : null;
}

function httpError(status, text) {
  const t = String(text ?? "").slice(0, 200).replace(/\s+/g, " ").trim();
  const label = status === 401 ? "401 Unauthorized — check the API key"
    : status === 403 ? "403 Forbidden — key lacks access to this model"
    : status === 404 ? `404 Not Found — check the URL (${t.slice(0, 80)})`
    : status === 429 ? `429 Rate limited${t ? ` — ${t.slice(0, 100)}` : ""}`
    : `${status} ${t.slice(0, 140)}`;
  const e = new Error(label);
  e.status = status;
  return e;
}

/** Caller signal + a hard timeout, combined. No provider call can hang forever. */
function withTimeout(signal, timeoutMs) {
  const t = AbortSignal.timeout(timeoutMs ?? 90000);
  return signal ? AbortSignal.any([signal, t]) : t;
}
function mapAbort(e, timeoutMs) {
  if (e.name === "AbortError") { const err = new Error("aborted"); err.aborted = true; throw err; }
  if (e.name === "TimeoutError") throw new Error(`Request timed out after ${Math.round((timeoutMs ?? 90000) / 1000)} s — the server accepted the connection but never answered.`);
  const msg = `Connection failed: ${e.cause?.code ?? e.message}`;
  const err = new Error(msg);
  if (e.status != null) err.status = e.status;
  throw err;
}

async function postJson(ep, payload, { signal, timeoutMs, headers = {} } = {}) {
  let res;
  try { res = await fetch(ep.url, { method: "POST", headers: { ...ep.headers, ...headers }, body: JSON.stringify(payload), signal: withTimeout(signal, timeoutMs) }); }
  catch (e) { mapAbort(e, timeoutMs); }
  if (!res.ok) throw httpError(res.status, await res.text().catch(() => ""));
  return res;
}

/** Non-streaming chat completion. Returns { text, toolCalls, stop, reasoning?, raw }. */
async function complete(cfg, { signal, timeoutMs } = {}) {
  if (!cfg.model) throw new Error("No model id set for this entry.");
  const { url: ep, headers } = endpoint(cfg, "chat");
  const payload = requestBody({ ...cfg, stream: false });
  const res = await postJson({ url: ep, headers }, payload, { signal, timeoutMs });
  const data = await res.json();
  const parsed = parseResponse(cfg.protocol, data);
  const meta = {
    ...(res.status != null ? { status: res.status } : {}),
    ...(parsed.usage === undefined && data.usage !== undefined ? { usage: data.usage } : {}),
    ...(parsed.usage === undefined && data.usageMetadata !== undefined ? { usage: data.usageMetadata } : {}),
  };
  // Some cloud models print tool calls as raw JSON / <tool> text instead of native tool_calls.
  // Parse those into real calls, hide the syntax from the visible text, and always drop
  // leaked chat-template control tokens (for example the im_start marker).
  const toolNames = new Set((cfg.tools || []).map((t) => t && t.name).filter(Boolean));
  const ex = extractToolCallsFromText(parsed.text || "", toolNames.size ? toolNames : null);
  let text = ex.text;
  const toolCalls = mergeToolCalls(Array.isArray(parsed.toolCalls) ? [...parsed.toolCalls] : [], ex.toolCalls);
  if (!(cfg.tools || []).length && text) text = stripRawToolCallTags(text);
  return { ...parsed, ...meta, text, toolCalls, raw: data };
}

/** Streaming completion: onEvent({text?, reasoning?, tool*}) per chunk; resolves to the full
 *  result. If the server ignores streaming (or the SSE parse yields nothing), the result is
 *  flagged `empty` so the caller can retry non-streaming instead of showing a blank reply. */

/** Parses <tool>...</tool> blocks from text content and emits tool calls. */
function parseTextToolCallsFromContent(text, tools, emit) {
  const re = /<tool>\s*(\{[\s\S]*?\})\s*<\/tool>/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    try {
      const rawObj = JSON.parse(m[1]);
      const obj = rawObj.args ? rawObj : { name: rawObj.name, args: rawObj.arguments ?? rawObj.args };
      if (obj && typeof obj.name === "string" && obj.name) {
        const id = 'txt-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        emit({ toolCallStart: { id, name: obj.name } });
        emit({ toolDelta: { index: 0, id, name: obj.name, args: JSON.stringify(obj.args ?? {}) } });
        // Store in tools map for final aggregation
        tools.set('text-' + id, { id, name: obj.name, args: JSON.stringify(obj.args ?? {}) });
      }
    } catch { /* malformed tool block is ignored */ }
  }
}


async function completeStream(cfg, onEvent, { signal, timeoutMs } = {}) {
  if (!cfg.model) throw new Error("No model id set for this entry.");
  const { url: ep, headers } = endpoint(cfg, "stream");
  const payload = requestBody({ ...cfg, stream: true });
  let res;
  try { res = await postJson({ url: ep, headers }, payload, { signal, timeoutMs }); }
  catch (e) { mapAbort(e, timeoutMs); }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "", full = "", reasoning = "", stop, sawData = false, streamModel = "", usage, finishReason;
  let badEvents = 0;
  // accumulate tool calls by index/id
  const tools = new Map();
  const blockKeys = new Map(); // Anthropic content-block index -> tool key
  const emit = (ev) => { try { onEvent?.(ev); } catch { /* UI callback errors must not kill the stream */ } };
  // Hide raw JSON/XML tool-call syntax and leaked chat-template tokens from the visible stream.
  const toolNames = new Set((cfg.tools || []).map((t) => t && t.name).filter(Boolean));
  const streamFilter = new ToolCallStreamFilter({ validNames: toolNames.size ? toolNames : null });
  let streamCut = false;
  try {
    readLoop: for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        sawData = true;
        const payloadStr = t.slice(5).trim();
        if (payloadStr === "[DONE]") continue;
        let evt;
        try { evt = JSON.parse(payloadStr); } catch { badEvents += 1; continue; }
        if (evt && evt.error) {
          const msg = typeof evt.error === "string" ? evt.error : (evt.error.message || JSON.stringify(evt.error));
          const se = new Error(`Stream error: ${String(msg).slice(0, 300)}`);
          se.streamError = true;
          throw se;
        }
        if (!streamModel) streamModel = String(evt.model || evt.modelVersion || evt.message?.model || "");
        if (evt.usage) usage = evt.usage;
        else if (evt.message?.usage) usage = evt.message.usage;
        else if (evt.message_start?.message?.usage) usage = evt.message_start.message.usage;
        else if (evt.message_delta?.usage) usage = evt.message_delta.usage;
        else if (evt.usageMetadata) usage = evt.usageMetadata;
        if (evt.choices?.[0]?.finish_reason) finishReason = evt.choices[0].finish_reason;
        else if (evt.delta?.stop_reason) finishReason = evt.delta.stop_reason;
        else if (evt.candidates?.[0]?.finishReason) finishReason = evt.candidates[0].finishReason;
        const parsed = parseStreamEvent(cfg.protocol, evt) ?? {};
        if (parsed.text) {
          full += parsed.text;
          const shown = streamFilter.feed(parsed.text);
          if (shown) emit({ text: shown });
          // A repeated tool call (3+ identical copies) means the model is looping: cut the
          // stream now instead of waiting for the token limit.
          if (streamFilter.repeated) { streamCut = true; break readLoop; }
        }
        // Also parse <tool>...</tool> blocks from the accumulated content
        parseTextToolCallsFromContent(full, tools, emit);
        if (parsed.reasoning) { reasoning += parsed.reasoning; emit({ reasoning: parsed.reasoning }); }
        for (const d of parsed.toolDeltas ?? []) {
          if (!d) continue; // skip sparse-array holes (delta at index>0 with no lower index in this event)
          const key = d.index !== undefined ? `idx-${d.index}` : (d.id ?? `idx-${(tools.size && [...tools.keys()].pop()) ?? 0}`);
          const tc = tools.get(key) ?? { id: d.id, name: "", args: "" };
          if (d.id) tc.id = d.id;
          if (d.name) tc.name += d.name;
          if (d.args) tc.args += d.args;
          tools.set(key, tc);
          emit({ toolDelta: d });
        }
        for (const tc of parsed.toolCalls ?? []) {
          const key = tc.id ?? uid(tc.name);
          tools.set(key, { id: key, name: tc.name, args: JSON.stringify(tc.args ?? {}) });
          emit({ toolCallStart: { id: key, name: tc.name } });
        }
        if (parsed.toolCallStart) {
          tools.set(parsed.toolCallStart.id, { id: parsed.toolCallStart.id, name: parsed.toolCallStart.name, args: "" });
          if (parsed.toolCallStart.index != null) blockKeys.set(parsed.toolCallStart.index, parsed.toolCallStart.id);
          emit({ toolCallStart: parsed.toolCallStart });
        }
        if (parsed.toolArgsDelta) {
          // Anthropic streams args by tool_use content-block index. Key by the block so
          // parallel tool calls never mix their arguments.
          const key = parsed.index != null ? blockKeys.get(parsed.index) : null;
          const target = key ? tools.get(key) : [...tools.values()].pop();
          if (target) { target.args += parsed.toolArgsDelta; emit({ toolArgsDelta: parsed.toolArgsDelta }); }
        }
        if (parsed.stop) stop = parsed.stop;
      }
    }
  } catch (e) { if (e?.streamError) { try { await reader.cancel(); } catch { /* closed */ } throw e; } mapAbort(e, timeoutMs); }
  if (streamCut) {
    try { await reader.cancel(); } catch { /* stream already closed */ }
  }
  const tailShown = streamFilter.flush();
  if (tailShown) emit({ text: tailShown });
  if (badEvents) emit({ note: `stream: skipped ${badEvents} malformed event(s)` });
  const nativeCalls = [...tools.values()].filter((tc) => tc.name).map((tc) => {
    let args = {};
    try { args = JSON.parse(tc.args || "{}"); } catch { args = { _raw: tc.args }; }
    return { id: tc.id ?? uid(tc.name), name: tc.name, args };
  });
  // Text tool calls: raw JSON lines or <tool> blocks the model printed instead of native calls.
  const extracted = extractToolCallsFromText(full, toolNames.size ? toolNames : null);
  const toolCalls = mergeToolCalls(nativeCalls, [...streamFilter.calls, ...extracted.toolCalls]);
  let text = stripSpecialTokens(extracted.text);
  if (!(cfg.tools || []).length && text) text = stripRawToolCallTags(text);
  const empty = !text.trim() && !toolCalls.length;
  if (empty && !sawData) emit({ streamUnsupported: true });
  return {
    text,
    toolCalls,
    stop,
    finishReason,
    usage,
    reasoning: reasoning || undefined,
    empty,
    ...(res.status != null ? { status: res.status } : {}),
    model: streamModel || undefined,
  };
}

// Streaming may be flaky on some proxies: a non-streaming retry salvages the answer —
// both on transport errors and on the silent-empty case (server ignored stream:true).
async function completeWithFallback(cfg, onEvent, { signal, timeoutMs, maxRetries = 2 } = {}) {
  // Transient provider failures (429/502/503/408 and transport errors) get up to 2 same-model
  // retries with backoff; once exhausted the error goes to the caller's model walk (agent.cjs).
  // Claude multi-account: a 429 rotates to the next saved account key for the SAME model before
  // spending a retry, so a rate-limited account never stalls the turn.
  const TRANSIENT = new Set([429, 502, 503, 408]);
  const accounts = (Array.isArray(cfg.accounts) ? cfg.accounts : []).filter((a) => a && a.apiKey);
  let cfgNow = cfg;
  let accountIdx = accounts.length > 1
    ? Math.max(0, accounts.findIndex((a) => a.id && a.id === cfg.accountId))
    : -1;
  const triedAccounts = new Set(accountIdx >= 0 ? [accounts[accountIdx].id] : []);
  let res;
  let attempt = 0;
  for (;;) {
    try { res = await completeStream(cfgNow, onEvent, { signal, timeoutMs }); break; }
    catch (e) {
      if (e.aborted || signal?.aborted) throw e;
      const transient = (e.status != null && TRANSIENT.has(e.status)) || String(e.message ?? "").startsWith("Connection failed");
      if (!transient) { emitError(onEvent, e); res = { text: "", toolCalls: [], empty: true }; break; }
      if (e.status === 429 && accounts.length > 1) {
        let next = -1;
        for (let i = 1; i < accounts.length; i += 1) {
          const idx = (accountIdx + i) % accounts.length;
          if (!triedAccounts.has(accounts[idx].id)) { next = idx; break; }
        }
        if (next >= 0) {
          accountIdx = next;
          triedAccounts.add(accounts[next].id);
          cfgNow = { ...cfg, apiKey: accounts[next].apiKey, accountId: accounts[next].id };
          try { onEvent?.({ accountSwitch: { id: accounts[next].id, name: accounts[next].name, model: cfg.model } }); } catch { /* UI callback */ }
          continue;
        }
      }
      if (attempt >= maxRetries) throw e;
      attempt += 1;
      await new Promise((r) => setTimeout(r, e.status === 429 ? 1200 : 400));
    }
  }
  if (res.empty && !(res.toolCalls ?? []).length) {
    let full = null;
    try {
      full = await complete(cfgNow, { signal, timeoutMs });
      if (full.text || (full.toolCalls ?? []).length) return full;
    } catch (e) { if (e.aborted || signal?.aborted) throw e; /* both paths empty */ }
    // last resort: a reasoning-only stream (some free proxies emit reasoning_content and
    // no content) - returning the reasoning beats a silent "empty reply" error
    if (res.reasoning && String(res.reasoning).trim()) return { ...res, text: String(res.reasoning), empty: false };
    if (full && !full.text && full.reasoning && String(full.reasoning).trim()) return { ...full, text: String(full.reasoning), empty: false };
  }
  return res;
}
function emitError(onEvent, e) { try { onEvent?.({ error: e.message }); } catch { /* ignore */ } }

const _modelsCache = new Map(); // url|auth -> { models, at, ttlMs } | { error, at, ttlMs }
const MODELS_CACHE_TTL_MS = 60 * 1000;
const MODELS_FAIL_TTL_MS = 10 * 1000;

/** Fetch model ids for the "Fetch models" link. Results are cached per endpoint. */
async function fetchModels(cfg) {
  if (!cfg.url) throw new Error("Enter a URL first.");
  const { url, headers } = endpoint(cfg, "models");
  const cacheKey = `${url}|${headers?.authorization || ""}`;
  const now = Date.now();
  const hit = _modelsCache.get(cacheKey);
  if (hit && now - hit.at < hit.ttlMs) {
    if (hit.error) throw hit.error;
    return { models: hit.models.slice() };
  }
  let res;
  const timeoutMs = 15000;
  try {
    try { res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) }); }
    catch (e) { mapAbort(e, timeoutMs); }
    if (!res.ok) throw httpError(res.status, await res.text());
    const data = await res.json();
    const models = (data.data ?? data.models ?? []).map((m) => m.id ?? m.name).filter(Boolean);
    if (_modelsCache.size >= 64) _modelsCache.clear();
    _modelsCache.set(cacheKey, { models, at: Date.now(), ttlMs: MODELS_CACHE_TTL_MS });
    return { models: models.slice() };
  } catch (e) {
    if (_modelsCache.size >= 64) _modelsCache.clear();
    _modelsCache.set(cacheKey, { error: e, at: Date.now(), ttlMs: MODELS_FAIL_TTL_MS });
    throw e;
  }
}

/**
 * Resolve the model id for a local endpoint. Missing/generic/default ("swift-qwen4")
 * values probe /v1/models (cached by fetchModels) and prefer a matching Swift Qwen4 id.
 * Falls back to the requested value or DEFAULT_LOCAL_MODEL when the probe fails.
 */
async function resolveLocalModel({ url, model, protocol = "openai", apiKey = "", fetchImpl } = {}) {
  const requested = String(model ?? "").trim();
  if (!isLocalEndpoint(url)) return requested;
  const needsProbe = !requested || requested === "qwen" || requested === "auto" || requested === DEFAULT_LOCAL_MODEL;
  if (!needsProbe) return requested;
  const probeCfg = { url, protocol, apiKey };
  if (typeof fetchImpl === "function") {
    // Test/injected fetch: bypass the module cache by reading the models endpoint directly.
    try {
      const { url: ep, headers } = endpoint(probeCfg, "models");
      const res = await fetchImpl(ep, { headers });
      if (res && res.ok) {
        const data = await res.json();
        const list = (data.data ?? data.models ?? []).map((m) => m.id ?? m.name).filter(Boolean).map(String);
        if (list.length) {
          if (requested && list.includes(requested)) return requested;
          if (requested) {
            const partial = list.find((m) => m.toLowerCase().includes(requested.toLowerCase()));
            if (partial) return partial;
          }
          const qwen = list.find((m) => /swift-qwen4|qwen4|qwen/i.test(m));
          if (qwen) return qwen;
          if (!requested) return list[0];
        }
      }
    } catch { /* fall through to default */ }
    return requested || DEFAULT_LOCAL_MODEL;
  }
  try {
    const { models } = await fetchModels(probeCfg);
    const list = (models || []).map(String).filter(Boolean);
    if (list.length) {
      if (requested && list.includes(requested)) return requested;
      if (requested) {
        const partial = list.find((m) => m.toLowerCase().includes(requested.toLowerCase()));
        if (partial) return partial;
      }
      const qwen = list.find((m) => /swift-qwen4|qwen4|qwen/i.test(m));
      if (qwen) return qwen;
      if (!requested) return list[0];
    }
  } catch { /* local probe is optional */ }
  return requested || DEFAULT_LOCAL_MODEL;
}

/** Test: send "hi", return the real reply or the real error. */
async function testModel(cfg) {
  if (!cfg.url) return { ok: false, error: "Fill the URL first." };
  if (!cfg.model) return { ok: false, error: "Fill the model id first." };
  try {
    const r = await complete({ ...cfg, messages: [{ role: "user", text: "hi" }], maxTokens: 32 }, { timeoutMs: 20000 });
    return { ok: true, reply: r.text };
  } catch (e) { return { ok: false, error: e.message }; }
}

/** Provider-side speech-to-text (settings voice.stt = "provider"). 16 kHz mono WAV bytes. */
async function transcribeAudio(cfg, wavBase64, mime = "audio/wav") {
  const { headers } = endpoint(cfg, "chat"); // auth only; the transcription path is built from base
  const base = baseUrl(cfg.url);
  const form = new FormData();
  form.append("file", new Blob([Buffer.from(wavBase64, "base64")], { type: mime }), "audio.wav");
  form.append("model", cfg.model || "whisper-1");
  let res;
  const timeoutMs = 60000;
  try { res = await fetch(`${base}/audio/transcriptions`, { method: "POST", headers: { authorization: headers.authorization ?? "" }, body: form, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { mapAbort(e, timeoutMs); }
  if (!res.ok) throw httpError(res.status, await res.text());
  const data = await res.json();
  return data.text ?? "";
}

module.exports = { baseUrl, endpoint, complete, completeStream, completeWithFallback, fetchModels, resolveLocalModel, DEFAULT_LOCAL_MODEL, testModel, transcribeAudio, parseResponse, httpError, openaiBody, parseTextToolCallsFromContent, isLocalEndpoint, isPolyStrata, isPolyStrataTarget, isOmniRouteEndpoint, polyStrataSampling, stripRawToolCallTags, mergeToolCalls, sanitizeCloudRequest, isPersonalSafeEndpoint, LOCAL_SAMPLING_DEFAULTS, POLYSTRATA_SAMPLING, requestBody };
