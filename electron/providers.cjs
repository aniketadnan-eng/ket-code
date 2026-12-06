// KetCode V5 — provider calls. Clean-room client for the three documented public HTTP
// interfaces (OpenAI / Anthropic / Google Gemini). A URL may arrive with or without
// /chat/completions or /v1 — normalised. Errors are surfaced VERBATIM to the UI: real
// status codes, real "connection refused", never a generic message.
const { truncate, uid } = require("./util.cjs");

/** Strips /chat/completions (and stray trailing slash) to get the base URL. */
function baseUrl(raw) {
  let u = String(raw ?? "").trim().replace(/\/+$/, "");
  u = u.replace(/\/chat\/completions$/, "");
  return u;
}

function hdr(protocol, apiKey) {
  if (protocol === "anthropic") return { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" };
  if (protocol === "gemini") return { "x-goog-api-key": apiKey, "content-type": "application/json" };
  return { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
}

function endpoint({ url, protocol = "openai", apiKey = "", model = "" }, action) {
  const base = baseUrl(url);
  if (action === "models") return { url: protocol === "anthropic" ? `${base}/v1/models` : `${base}/models`, headers: hdr(protocol, apiKey) };
  if (protocol === "anthropic") return { url: `${base}/v1/messages`, headers: hdr(protocol, apiKey) };
  if (protocol === "gemini") return { url: `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, headers: hdr(protocol, apiKey) };
  return { url: `${base}/chat/completions`, headers: hdr(protocol, apiKey) };
}

// ---- request body assembly ----------------------------------------------------
// Messages arrive protocol-agnostic:
//   { role: 'system'|'user'|'assistant'|'tool', text?, toolCalls?:[{id,name,args}], toolCallId?, toolName?, images?:[{mime,data}] }
function openaiBody({ model, messages, tools, maxTokens, temperature, stream }) {
  const msgs = [];
  for (const m of messages) {
    if (m.role === "system") { msgs.push({ role: "system", content: m.text ?? "" }); continue; }
    if (m.role === "tool") {
      msgs.push({ role: "tool", tool_call_id: m.toolCallId ?? m.toolName ?? "tool", content: truncate(m.text ?? "", 120000) || "(no output)" });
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
  if (tools?.length) body.tools = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema ?? { type: "object", properties: {} } } }));
  return body;
}

function anthropicBody({ model, messages, tools, maxTokens, temperature, stream, system }) {
  const sys = messages.filter((m) => m.role === "system").map((m) => m.text ?? "").join("\n\n") || system || "";
  const msgs = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: m.toolCallId ?? m.toolName, content: truncate(m.text ?? "", 120000) || "(no output)" }] });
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
  if (tools?.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema ?? { type: "object", properties: {} } }));
  return body;
}

function geminiBody({ model, messages, tools, maxTokens, temperature, stream, system }) {
  const sys = messages.filter((m) => m.role === "system").map((m) => m.text ?? "").join("\n\n") || system || "";
  const contents = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      contents.push({ role: "user", parts: [{ functionResponse: { name: m.toolName ?? "tool", response: { result: truncate(m.text ?? "", 120000) || "(no output)" } } }] });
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
  if (tools?.length) body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema ?? { type: "object", properties: {} } })) }];
  return body;
}

function requestBody(cfg) {
  if (cfg.protocol === "anthropic") return anthropicBody(cfg);
  if (cfg.protocol === "gemini") return geminiBody(cfg);
  return openaiBody(cfg);
}

// ---- response parsing ---------------------------------------------------------
/** Normalises a full (non-streaming) response to { text, toolCalls:[{id,name,args}] }. */
function parseResponse(protocol, data) {
  if (protocol === "anthropic") {
    const text = (data.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
    const toolCalls = (data.content ?? []).filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} }));
    const stop = data.stop_reason === "max_tokens" ? "length" : undefined;
    return { text, toolCalls, stop };
  }
  if (protocol === "gemini") {
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const text = parts.filter((p) => p.text).map((p) => p.text).join("");
    const toolCalls = parts.filter((p) => p.functionCall).map((p, i) => ({ id: `call-${i}`, name: p.functionCall.name, args: p.functionCall.args ?? {} }));
    return { text, toolCalls };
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
  return { text, toolCalls, stop: data.choices?.[0]?.finish_reason === "length" ? "length" : undefined, reasoning };
}

/** Parses one SSE data payload; returns { text?, toolCalls? } or null for keep-alives. */
function parseStreamEvent(protocol, evt) {
  if (protocol === "anthropic") {
    if (evt.type === "content_block_start" && evt.content_block?.type === "tool_use") return { toolCallStart: { id: evt.content_block.id, name: evt.content_block.name } };
    if (evt.type === "content_block_delta") {
      if (evt.delta?.type === "text_delta") return { text: evt.delta.text ?? "" };
      if (evt.delta?.type === "input_json_delta") return { toolArgsDelta: evt.delta.partial_json ?? "" };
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
    return Object.keys(out).length ? out : null;
  }
  const delta = evt.choices?.[0]?.delta ?? {};
  const out = {};
  if (delta.content) out.text = delta.content;
  if (delta.reasoning_content || delta.reasoning) out.reasoning = delta.reasoning_content ?? delta.reasoning;
  if (delta.tool_calls) {
    for (const tc of delta.tool_calls) {
      const i = tc.index ?? 0;
      (out.toolDeltas ??= [])[i] ??= { id: undefined, name: "", args: "" };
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
  throw new Error(`Connection failed: ${e.cause?.code ?? e.message}`);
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
  return { ...parsed, raw: data };
}

/** Streaming completion: onEvent({text?, reasoning?, tool*}) per chunk; resolves to the full
 *  result. If the server ignores streaming (or the SSE parse yields nothing), the result is
 *  flagged `empty` so the caller can retry non-streaming instead of showing a blank reply. */
async function completeStream(cfg, onEvent, { signal, timeoutMs } = {}) {
  if (!cfg.model) throw new Error("No model id set for this entry.");
  const { url: ep, headers } = endpoint(cfg, "chat");
  const payload = requestBody({ ...cfg, stream: true });
  let res;
  try { res = await postJson({ url: ep, headers }, payload, { signal, timeoutMs }); }
  catch (e) { mapAbort(e, timeoutMs); }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "", full = "", reasoning = "", stop, sawData = false;
  // accumulate tool calls by index/id
  const tools = new Map();
  const emit = (ev) => { try { onEvent?.(ev); } catch { /* UI callback errors must not kill the stream */ } };
  try {
    for (;;) {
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
        try { evt = JSON.parse(payloadStr); } catch { continue; }
        const parsed = parseStreamEvent(cfg.protocol, evt) ?? {};
        if (parsed.text) { full += parsed.text; emit({ text: parsed.text }); }
        if (parsed.reasoning) { reasoning += parsed.reasoning; emit({ reasoning: parsed.reasoning }); }
        for (const d of parsed.toolDeltas ?? []) {
          const key = d.id ?? `idx-${(tools.size && [...tools.keys()].pop()) ?? 0}`;
          const tc = tools.get(key) ?? { id: d.id, name: "", args: "" };
          if (d.id) tc.id = d.id;
          if (d.name) tc.name += d.name;
          if (d.args) tc.args += d.args;
          tools.set(key, tc);
          emit({ toolDelta: d });
        }
        if (parsed.toolCallStart) { tools.set(parsed.toolCallStart.id, { id: parsed.toolCallStart.id, name: parsed.toolCallStart.name, args: "" }); emit({ toolCallStart: parsed.toolCallStart }); }
        if (parsed.toolArgsDelta) {
          // Anthropic streams args by tool_use block id
          const last = [...tools.values()].pop();
          if (last) { last.args += parsed.toolArgsDelta; emit({ toolArgsDelta: parsed.toolArgsDelta }); }
        }
        if (parsed.stop) stop = parsed.stop;
      }
    }
  } catch (e) { mapAbort(e, timeoutMs); }
  const toolCalls = [...tools.values()].filter((tc) => tc.name).map((tc) => {
    let args = {};
    try { args = JSON.parse(tc.args || "{}"); } catch { args = { _raw: tc.args }; }
    return { id: tc.id ?? uid(tc.name), name: tc.name, args };
  });
  const empty = !full && !toolCalls.length;
  if (empty && !sawData) emit({ streamUnsupported: true });
  return { text: full, toolCalls, stop, reasoning: reasoning || undefined, empty };
}

// Streaming may be flaky on some proxies: a non-streaming retry salvages the answer —
// both on transport errors and on the silent-empty case (server ignored stream:true).
async function completeWithFallback(cfg, onEvent, { signal, timeoutMs } = {}) {
  let res;
  try { res = await completeStream(cfg, onEvent, { signal, timeoutMs }); }
  catch (e) {
    if (e.aborted || signal?.aborted) throw e;
    if (e.message?.startsWith("Connection failed") || e.status === 429) throw e; // transport-level: caller's fallback list handles it
    emitError(onEvent, e);
    res = { text: "", toolCalls: [], empty: true };
  }
  if (res.empty && !(res.toolCalls ?? []).length) {
    let full = null;
    try {
      full = await complete(cfg, { signal, timeoutMs });
      if (full.text || (full.toolCalls ?? []).length) return full;
    } catch (e) { if (e.aborted || signal?.aborted) throw e; /* both paths empty */ }
    // last resort: a reasoning-only stream (some free proxies emit reasoning_content and
    // no content) — returning the reasoning beats a silent "empty reply" error
    if (res.reasoning && String(res.reasoning).trim()) return { ...res, text: String(res.reasoning), empty: false };
    if (full && !full.text && full.reasoning && String(full.reasoning).trim()) return { ...full, text: String(full.reasoning), empty: false };
  }
  return res;
}
function emitError(onEvent, e) { try { onEvent?.({ error: e.message }); } catch { /* ignore */ } }

/** Fetch model ids for the "Fetch models" link. */
async function fetchModels(cfg) {
  if (!cfg.url) throw new Error("Enter a URL first.");
  const { url, headers } = endpoint(cfg, "models");
  let res;
  try { res = await fetch(url, { headers }); }
  catch (e) { throw new Error(`Connection failed: ${e.cause?.code ?? e.message}`); }
  if (!res.ok) throw httpError(res.status, await res.text());
  const data = await res.json();
  const models = (data.data ?? data.models ?? []).map((m) => m.id ?? m.name).filter(Boolean);
  return { models };
}

/** Test: send "hi", return the real reply or the real error. */
async function testModel(cfg) {
  if (!cfg.url) return { ok: false, error: "Fill the URL first." };
  if (!cfg.model) return { ok: false, error: "Fill the model id first." };
  try {
    const r = await complete({ ...cfg, messages: [{ role: "user", text: "hi" }], maxTokens: 32 });
    return { ok: true, reply: r.text };
  } catch (e) { return { ok: false, error: e.message }; }
}

/** Provider-side speech-to-text (settings voice.stt = "provider"). 16 kHz mono WAV bytes. */
async function transcribeAudio(cfg, wavBase64, mime = "audio/wav") {
  const { url: ep, headers } = endpoint(cfg, "chat");
  const base = baseUrl(cfg.url);
  const form = new FormData();
  form.append("file", new Blob([Buffer.from(wavBase64, "base64")], { type: mime }), "audio.wav");
  form.append("model", cfg.model || "whisper-1");
  let res;
  try { res = await fetch(`${base}/audio/transcriptions`, { method: "POST", headers: { authorization: headers.authorization ?? "" }, body: form }); }
  catch (e) { throw new Error(`Connection failed: ${e.cause?.code ?? e.message}`); }
  if (!res.ok) throw httpError(res.status, await res.text());
  const data = await res.json();
  return data.text ?? "";
}

module.exports = { baseUrl, endpoint, complete, completeStream, completeWithFallback, fetchModels, testModel, transcribeAudio, parseResponse, httpError, openaiBody };
