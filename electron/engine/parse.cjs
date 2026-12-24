"use strict";

/**
 * Central argument parser with automatic JSON-string coercion for arrays/objects.
 * Eliminates malformed `tasks`, `files`, `agents`, etc. when models double-encode JSON.
 */

function tryParseJson(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return val;
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      const repaired = repairJson(trimmed);
      if (repaired !== null) return repaired;
      return val;
    }
  }
  const repaired = repairJson(trimmed);
  if (repaired !== null && typeof repaired === "object") return repaired;
  return val;
}

/**
 * Parse raw tool arguments (string or object) and coerce any JSON-stringified
 * array/object fields according to optional schema hints.
 */
/**
 * Best-effort repair of malformed JSON strings produced by models:
 *  - trailing commas
 *  - single-quoted strings
 *  - unquoted object keys
 *  - extracting the first JSON object/array from surrounding prose
 * Returns the original string if no repair succeeds.
 */
function repairJson(str) {
  if (typeof str !== "string") return str;
  const trimmed = str.trim();
  if (!trimmed) return str;
  const attempts = [];
  attempts.push(trimmed);
  // strip markdown fences
  const fenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (fenced !== trimmed) attempts.push(fenced);
  // extract first balanced {...} or [...]
  const objMatch = trimmed.match(/\{[\s\S]*\}/);
  if (objMatch) attempts.push(objMatch[0]);
  const arrMatch = trimmed.match(/\[[\s\S]*\]/);
  if (arrMatch) attempts.push(arrMatch[0]);

  for (const cand of attempts) {
    // trailing commas
    const clean = cand.replace(/,(\s*[}\]])/g, "$1");
    // single-quoted strings -> double-quoted strings, unquoted keys -> quoted keys
    const relaxed = clean.replace(/'([^']*)'/g, '"$1"').replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3');
    for (const base of clean === relaxed ? [clean] : [clean, relaxed]) {
      const closed = closeTruncatedJson(base);
      for (const variant of closed && closed !== base ? [base, closed] : [base]) {
        try {
          return JSON.parse(variant);
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

/**
 * Models often cut a JSON object one brace short (for example a tool call printed in a
 * fence). Append the missing closing quote/brackets so it can still be parsed.
 */
function closeTruncatedJson(str) {
  const s = String(str ?? "").trim();
  if (!s || (s[0] !== "{" && s[0] !== "[")) return null;
  const stack = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") stack.pop();
  }
  if (stack.length === 0 && !inStr) return null;
  let out = s.replace(/[,\s]+$/, "");
  if (out.endsWith(":")) out = out.slice(0, -1);
  if (inStr) out += '"';
  for (let i = stack.length - 1; i >= 0; i -= 1) out += stack[i] === "{" ? "}" : "]";
  return out;
}

function parseToolArgs(rawArgs, schema) {
  let obj = rawArgs;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      const repaired = repairJson(obj);
      if (repaired !== null) {
        obj = repaired;
      } else {
        return { ok: false, error: "Invalid JSON in tool arguments", args: {} };
      }
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, error: "Tool arguments must be a JSON object", args: {} };
  }

  const out = { ...obj };
  const props = schema?.properties || {};

  for (const [key, val] of Object.entries(out)) {
    const expectedType = props[key]?.type;
    if (typeof val === "string") {
      if (expectedType === "array" || expectedType === "object") {
        out[key] = tryParseJson(val);
      } else if (expectedType === "boolean") {
        if (val === "true") out[key] = true;
        else if (val === "false") out[key] = false;
      } else if (expectedType === "number" || expectedType === "integer") {
        const n = Number(val);
        if (!Number.isNaN(n) && val.trim() !== "") out[key] = n;
      } else if (!expectedType) {
        // Opportunistically coerce obvious JSON arrays/objects
        const parsed = tryParseJson(val);
        if (typeof parsed === "object" && parsed !== null) {
          out[key] = parsed;
        }
      }
    }
  }

  return { ok: true, args: out };
}

// ---- chat-template special tokens & raw-JSON tool calls -----------------------------------
// Free cloud models served through a router sometimes leak chat-template control tokens
// (for example the im_start / im_end markers) and print tool calls as plain JSON text
// ({"name":"read_file","arguments":{...}}) instead of using native tool_calls. Both used to
// reach the screen and stall the loop: the tool was never executed and the model repeated
// the JSON forever. Claude Code / OpenCode keep the model on track by parsing these text
// forms, hiding tool syntax from the stream, and cutting repetition loops early.

const SPECIAL_TOKEN_RE = /<\|[^|>\n]{1,48}\|>/g;
// A leaked <|im_start|> is often followed by the role word (or its tail "late").
const IM_START_ROLE_RE = /<\|im_start\|>\s*(?:assistant|user|system|tool|late|ssistant)?/gi;
const XML_TOOL_TAG_SRC = "<(?:antml:)?\\/?(?:tool|tool_call|tool_calls|function_calls|function_results|invoke|function|parameter)(?=[\\s=>])[^>]*>";
const XML_TOOL_TAG_RE = new RegExp(XML_TOOL_TAG_SRC, "gi");
// Qwen XML tool-call fallback ported from Qwen Code (Apache-2.0):
// https://github.com/QwenLM/qwen-code packages/core/src/core/xml-tool-call-fallback.ts
// Two dialects are recognised:
//   <function=name><parameter=arg>value</parameter></function>
//   <invoke name="name"><parameter name="arg">value</parameter></invoke>
const QWEN_CALL_RE = /<(?:antml:)?invoke\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/(?:antml:)?invoke>|<(?:antml:)?function\s*=\s*["']?([^\s<>"']+)["']?\s*>([\s\S]*?)<\/(?:antml:)?function>/gi;
const QWEN_CALL_OPEN_RE = /<(?:antml:)?(?:function\s*=|invoke\s+name\s*=)/i;
const QWEN_PARAM_RE = /<(?:antml:)?parameter(?:\s+name\s*=\s*["']([^"']+)["']|\s*=\s*["']?([^\s<>"']+)["']?)\s*>([\s\S]*?)<\/(?:antml:)?parameter>/gi;

/** Remove chat-template control tokens (and a role word glued to im_start) from text. */
function stripSpecialTokens(text) {
  const s = String(text ?? "");
  if (!s) return "";
  if (s.indexOf("<|") === -1) return s;
  return s.replace(IM_START_ROLE_RE, "").replace(SPECIAL_TOKEN_RE, "");
}

const ROLE_WORDS = ["assistant", "user", "system", "tool", "late", "ssistant"];
function isRolePrefix(word) {
  const w = String(word || "").toLowerCase();
  if (!w) return false;
  return ROLE_WORDS.some((r) => r.startsWith(w));
}

function normalizeNameSet(validNames) {
  if (!validNames) return null;
  if (validNames instanceof Set) return validNames.size ? validNames : null;
  if (Array.isArray(validNames)) {
    const set = new Set(validNames.filter((n) => typeof n === "string" && n));
    return set.size ? set : null;
  }
  return null;
}

function coerceToolArgs(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return {};
    try {
      const v = JSON.parse(s);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch { /* try repair */ }
    const rep = repairJson(s);
    if (rep && typeof rep === "object" && !Array.isArray(rep)) return rep;
    return { _raw: raw };
  }
  return {};
}

/**
 * If `obj` looks like a text tool call, return { name, args } (no id).
 * Accepts { name, arguments }, { name, args }, { name, parameters }, { name, input }
 * and the OpenAI shape { function: { name, arguments } }.
 * When a known tool-name set is given, the name must be in it; otherwise an explicit
 * arguments key is required so ordinary JSON data ({ "name": "John" }) is never a call.
 */
function parseToolCallObject(obj, validNames) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  let name = null;
  let rawArgs;
  let hasArgsKey = false;
  const fn = obj.function && typeof obj.function === "object" ? obj.function : null;
  if (typeof obj.name === "string" && obj.name.trim()) {
    name = obj.name.trim();
    for (const k of ["arguments", "args", "parameters", "input"]) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) { rawArgs = obj[k]; hasArgsKey = true; break; }
    }
  } else if (fn && typeof fn.name === "string" && fn.name.trim()) {
    name = fn.name.trim();
    if (Object.prototype.hasOwnProperty.call(fn, "arguments")) { rawArgs = fn.arguments; hasArgsKey = true; }
  }
  if (!name || !/^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/.test(name)) return null;
  const known = normalizeNameSet(validNames);
  if (known) {
    if (!known.has(name)) return null;
  } else if (!hasArgsKey) {
    return null;
  }
  return { name, args: hasArgsKey ? coerceToolArgs(rawArgs) : {} };
}

/** End index (exclusive) of the balanced JSON object starting at `start`, or -1. */
function findBalancedJson(text, start) {
  const s = String(text ?? "");
  if (s[start] !== "{") return -1;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}


/** Decode the five XML entities Qwen XML tool calls may contain. */
function decodeXmlEntities(s) {
  const v = String(s ?? "");
  if (v.indexOf("&") === -1) return v;
  return v
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Strip one delimiting newline after the open tag and before the close tag
 *  (Qwen XML dialect). Other whitespace stays: edit/write content needs its indent. */
function stripDelimitingNewlines(value) {
  let s = String(value ?? "");
  if (s.startsWith("\r\n")) s = s.slice(2);
  else if (s.startsWith("\n")) s = s.slice(1);
  if (s.endsWith("\r\n")) s = s.slice(0, -2);
  else if (s.endsWith("\n")) s = s.slice(0, -1);
  return s;
}

/** Qwen XML parameter value: keep scalars as strings (schema coercion happens later);
 *  parse JSON objects/arrays so nested arguments reach the tool correctly. */
function parseQwenParamValue(raw) {
  const s = decodeXmlEntities(stripDelimitingNewlines(raw));
  if (!s) return "";
  const t = s.trim();
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      const v = JSON.parse(t);
      if (v && typeof v === "object") return v;
    } catch { /* try repair */ }
    const rep = repairJson(t);
    if (rep && typeof rep === "object") return rep;
  }
  return s;
}

function mergeSpans(spans) {
  const sorted = spans.slice().sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const sp of sorted) {
    const last = merged[merged.length - 1];
    if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1]);
    else merged.push([sp[0], sp[1]]);
  }
  return merged;
}

function spanContains(spans, index) {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const sp = spans[mid];
    if (index < sp[0]) high = mid - 1;
    else if (index >= sp[1]) low = mid + 1;
    else return true;
  }
  return false;
}

/** Closed parameter value spans: documentation markers inside file content are data. */
function collectQwenValueSpans(text) {
  const spans = [];
  const re = new RegExp(QWEN_PARAM_RE.source, "gi");
  let m;
  while ((m = re.exec(text))) spans.push([m.index, m.index + m[0].length]);
  return mergeSpans(spans);
}

/** Documentation regions where XML call syntax is shown, not emitted:
 *  fenced code blocks, indented code blocks, HTML comments at line start, <example>.
 *  Ported from Qwen Code's fence / documentation / example guards. */
function computeQwenDocSpans(text, dataSpans) {
  const spans = [];
  const lines = String(text ?? "").split("\n");
  let off = 0;
  let lastEnd = 0;
  let fence = null;
  let indentedStart = -1;
  let exampleDepth = 0;
  let exampleStart = -1;
  let prevBlank = true;
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const ls = off;
    const le = off + line.length;
    off = le + 1;
    lastEnd = le;
    const blank = line.trim() === "";
    if (dataSpans.length && spanContains(dataSpans, ls)) { prevBlank = false; continue; }
    const fm = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (fm && fm[1][0] === fence.ch && fm[1].length >= fence.len && line.slice(fm[0].length).trim() === "") {
        spans.push([fence.start, le]);
        fence = null;
      }
      prevBlank = false;
      continue;
    }
    if (indentedStart >= 0) {
      if (/^(?: {4,}|\t)\S/.test(line) || blank) { prevBlank = blank; continue; }
      spans.push([indentedStart, lastEnd]);
      indentedStart = -1;
    }
    if (fm) { fence = { ch: fm[1][0], len: fm[1].length, start: ls }; prevBlank = false; continue; }
    if (/^(?: {4,}|\t)\S/.test(line) && prevBlank) { indentedStart = ls; prevBlank = false; continue; }
    const cm = /^ {0,3}<!--/.exec(line);
    if (cm) {
      const cs = ls + cm[0].length - 4;
      const close = text.indexOf("-->", cs + 4);
      spans.push([cs, close === -1 ? text.length : close + 3]);
      prevBlank = false;
      continue;
    }
    const exRe = /<(\/?)example(?=[\s/>])[^>]*>/gi;
    let em;
    while ((em = exRe.exec(line))) {
      const pos = ls + em.index;
      if (spanContains(dataSpans, pos)) continue;
      if (em[1]) {
        if (exampleDepth > 0) {
          exampleDepth -= 1;
          if (exampleDepth === 0) spans.push([exampleStart, pos + em[0].length]);
        }
      } else if (!/\/\s*>$/.test(em[0])) {
        if (exampleDepth === 0) exampleStart = pos;
        exampleDepth += 1;
      }
    }
    prevBlank = blank;
  }
  if (fence) spans.push([fence.start, text.length]);
  if (indentedStart >= 0) spans.push([indentedStart, lastEnd]);
  if (exampleDepth > 0) spans.push([exampleStart, text.length]);
  return mergeSpans(spans);
}

/**
 * Parse Qwen4 / Qwen3-Coder XML function blocks (same shapes Qwen Code parses):
 *   <function=name><parameter=arg>value</parameter>...</function>
 *   <invoke name="name"><parameter name="arg">value</parameter>...</invoke>
 * Returns [{ name, args }] for every block whose name passes validNames.
 * Blocks inside documentation (fences, <example>, comments, indented code), with
 * duplicate parameter names, with no parameters, or with stray call markup are dropped.
 */
function parseQwenXmlFunctions(xml, validNames, options) {
  if (options && options.xml === false) return [];
  const known = normalizeNameSet(validNames);
  const src = String(xml ?? "");
  const out = [];
  if (!src) return out;
  const dataSpans = collectQwenValueSpans(src);
  const docSpans = computeQwenDocSpans(src, dataSpans);
  const re = new RegExp(QWEN_CALL_RE.source, "gi");
  let m;
  while ((m = re.exec(src))) {
    if (spanContains(docSpans, m.index)) continue;
    const name = String(m[1] ?? m[3] ?? "").trim();
    const body = m[2] ?? m[4] ?? "";
    if (!name || (known && !known.has(name))) continue;
    const args = {};
    let dup = false;
    const pRe = new RegExp(QWEN_PARAM_RE.source, "gi");
    let p;
    while ((p = pRe.exec(body))) {
      const pname = String(p[1] ?? p[2] ?? "").trim();
      if (!pname || Object.prototype.hasOwnProperty.call(args, pname)) { dup = true; break; }
      args[pname] = parseQwenParamValue(p[3]);
    }
    if (dup || Object.keys(args).length === 0) continue;
    const leftover = body.replace(new RegExp(QWEN_PARAM_RE.source, "gi"), "");
    if (/<(?:antml:)?\/?(?:function|invoke|parameter)(?=[\s=>])/i.test(leftover)) continue;
    if (/^ {0,3}(?:`{3,}|~{3,})/m.test(leftover)) continue;
    out.push({ name, args });
  }
  return out;
}

/** Remove XML call blocks that sit outside documentation regions and collect them. */
function consumeQwenXmlCalls(text, known, add) {
  const src = String(text ?? "");
  if (!QWEN_CALL_OPEN_RE.test(src)) return src;
  const dataSpans = collectQwenValueSpans(src);
  const docSpans = computeQwenDocSpans(src, dataSpans);
  const re = new RegExp(QWEN_CALL_RE.source, "gi");
  let out = "";
  let cursor = 0;
  let m;
  while ((m = re.exec(src))) {
    if (spanContains(docSpans, m.index)) continue;
    out += src.slice(cursor, m.index);
    parseQwenXmlFunctions(m[0], known).forEach(add);
    cursor = m.index + m[0].length;
    if (src[cursor] === "\r" && src[cursor + 1] === "\n") cursor += 2;
    else if (src[cursor] === "\n") cursor += 1;
  }
  if (cursor === 0) return src;
  out += src.slice(cursor);
  return out;
}

/** Strip leftover XML tool markup outside documentation regions (examples stay visible). */
function stripXmlToolMarkup(text) {
  const s = String(text ?? "");
  if (!/<(?:antml:)?\/?(?:tool|tool_call|tool_calls|function_calls|function_results|invoke|function|parameter)(?=[\s=>])/i.test(s)) return s;
  const docSpans = computeQwenDocSpans(s, collectQwenValueSpans(s));
  const re = new RegExp(XML_TOOL_TAG_SRC, "gi");
  let out = "";
  let cursor = 0;
  let changed = false;
  let m;
  while ((m = re.exec(s))) {
    if (spanContains(docSpans, m.index)) continue;
    out += s.slice(cursor, m.index);
    cursor = m.index + m[0].length;
    changed = true;
  }
  if (!changed) return s;
  out += s.slice(cursor);
  return out.replace(/[ \t]*\r?\n(?:[ \t]*\r?\n){2,}/g, "\n\n").trim();
}

function callSig(name, args) {
  let a = "{}";
  try { a = JSON.stringify(args ?? {}); } catch { a = String(args); }
  return `${name}|${a}`;
}

/**
 * Pull real tool calls out of reply text (raw JSON lines, <tool>{...}</tool>, <tool_call>...
 * blocks). Returns the cleaned text (tool syntax and control tokens removed) plus deduped
 * tool calls. Known tool names reject false positives; without them, an arguments key is
 * required.
 */
function extractToolCallsFromText(text, validNames, options) {
  const known = normalizeNameSet(validNames);
  let s = stripSpecialTokens(String(text ?? ""));
  const calls = [];
  const seen = new Set();
  const add = (tc) => {
    if (!tc || calls.length >= 24) return;
    const sig = callSig(tc.name, tc.args);
    if (seen.has(sig)) return;
    seen.add(sig);
    calls.push({ id: `txt-${calls.length}-${tc.name}`, name: tc.name, args: tc.args ?? {} });
  };
  if (!s) return { text: "", toolCalls: [] };

  // 0) Qwen4 / Qwen3-Coder XML tool calls:
  //    <tool_call><function=name><parameter=arg>value</parameter></function></tool_call>
  //    <invoke name="name"><parameter name="arg">value</parameter></invoke>
  //    Basalt / vLLM usually turn this into native tool_calls, but when a model prints it
  //    as text we parse it here (ported from Qwen Code) instead of stalling the loop.
  if (options?.xml !== false && (QWEN_CALL_OPEN_RE.test(s) || /<tool_call>/i.test(s))) {
    const sDocs = computeQwenDocSpans(s, collectQwenValueSpans(s));
    s = s.replace(/<tool_call>\s*([\s\S]*?)<\/tool_call>/gi, (whole, inner, offset) => {
      if (spanContains(sDocs, offset)) return whole;
      if (!/<(?:antml:)?function\s*=/i.test(inner)) return whole; // JSON-style <tool_call> is handled below
      parseQwenXmlFunctions(inner, known).forEach(add);
      return "";
    });
    // Unwrapped <function=name> / <invoke name=...> blocks (no <tool_call> wrapper).
    s = consumeQwenXmlCalls(s, known, add);
  }

  // 1) <tool>{"name":...,"args":...}</tool> blocks.
  s = s.replace(/<tool>\s*([\s\S]*?)\s*<\/tool>/gi, (whole, inner) => {
    let obj = null;
    try { obj = JSON.parse(inner); } catch { obj = repairJson(inner); }
    const tc = parseToolCallObject(obj, known);
    if (tc) { add(tc); return ""; }
    return whole;
  });

  // 1b) Fenced JSON blocks that are tool calls (even if cut one brace short).
  s = s.replace(/```(?:json|jsonc)?[ \t]*\r?\n([\s\S]*?)```/gi, (whole, inner) => {
    let obj = null;
    try { obj = JSON.parse(inner.trim()); } catch { obj = repairJson(inner); }
    const tc = parseToolCallObject(obj, known);
    if (tc) { add(tc); return ""; }
    return whole;
  });

  // 2) Raw JSON tool-call objects anywhere in the text (own line or inline).
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "{") {
      const end = findBalancedJson(s, i);
      if (end > i) {
        const chunk = s.slice(i, end);
        let obj = null;
        try { obj = JSON.parse(chunk); } catch { obj = repairJson(chunk); }
        const tc = parseToolCallObject(obj, known);
        if (tc) {
          add(tc);
          i = end;
          continue;
        }
      } else if (end < 0) {
        // A cut-off JSON object (one closing brace short): repair the tail and use it.
        const tail = s.slice(i);
        if (/^\{\s*"(?:name|tool|function|arguments|args)"/.test(tail)) {
          const rep = repairJson(tail);
          const tc = rep && typeof rep === "object" ? parseToolCallObject(rep, known) : null;
          if (tc) {
            add(tc);
            break;
          }
        }
      }
    }
    out += s[i];
    i += 1;
  }

  if (calls.length > 0) {
    out = out
      .replace(/```(?:json|jsonc)?\s*```/gi, "")
      .replace(/^[ \t]*\n/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  // Strip leftover XML tool markup (with or without parsed calls); docs stay readable.
  out = stripXmlToolMarkup(out);
  return { text: out, toolCalls: calls };
}

/** True when fenced content looks like an attempted tool call (known tool name or args key). */
function looksLikeToolCallFence(inner, known) {
  const s = String(inner ?? "");
  const names = normalizeNameSet(known);
  const m = /["']?(?:name|tool|function)["']?\s*:\s*["']([A-Za-z_][\w.-]*)["']/.exec(s);
  if (m && names && names.has(m[1])) return true;
  return /["']?(?:arguments|args|parameters)["']?\s*:/.test(s) && /["']?(?:name|tool)["']?\s*:/.test(s);
}

/**
 * Streaming-safe filter (same role as Claude Code / OpenCode stream guards):
 *  - strips chat-template control tokens even when a token is split across deltas;
 *  - hides raw JSON tool calls and XML tool blocks from the visible stream;
 *  - collects the calls so the loop can execute them;
 *  - flags `repeated` when the same call repeats 3+ times, so the caller can cut the
 *    runaway stream early instead of waiting for the token limit.
 */
class ToolCallStreamFilter {
  constructor({ validNames = null, maxCalls = 16 } = {}) {
    this.known = normalizeNameSet(validNames);
    this.maxCalls = maxCalls;
    this.calls = [];
    this.seen = new Set();
    this.pending = "";
    this._specialTail = "";
    this._sigCounts = new Map();
    this._stripRoleNext = false;
    this._roleTail = "";
    this.repeated = false;
  }

  _add(tc) {
    if (!tc) return;
    const sig = callSig(tc.name, tc.args);
    if (!this.seen.has(sig) && this.calls.length < this.maxCalls) {
      this.seen.add(sig);
      this.calls.push({ id: `txt-${this.calls.length}-${tc.name}`, name: tc.name, args: tc.args ?? {} });
    }
    const n = (this._sigCounts.get(sig) || 0) + 1;
    this._sigCounts.set(sig, n);
    if (n >= 3) this.repeated = true;
  }

  feed(delta) {
    let s = this._specialTail + String(delta ?? "");
    this._specialTail = "";
    if (this._roleTail) { s = this._roleTail + s; this._roleTail = ""; }
    if (!s && !this._stripRoleNext) return "";
    if (this._stripRoleNext) {
      const role = /^[ \t]*(?:assistant|user|system|tool|late|ssistant)\b[ \t]*\r?\n?/i.exec(s);
      if (role) {
        s = s.slice(role[0].length);
        this._stripRoleNext = false;
      } else {
        const letters = /^[ \t]*([A-Za-z]{1,9})$/.exec(s);
        if (letters && isRolePrefix(letters[1])) { this._roleTail = letters[1]; return ""; }
        this._stripRoleNext = false;
      }
    }
    // im_start token directly followed by a role word cut at the chunk edge.
    const imTail = /<\|im_start\|>[ \t]*([A-Za-z]{1,9})$/.exec(s);
    if (imTail && isRolePrefix(imTail[1])) {
      s = s.slice(0, imTail.index);
      this._roleTail = this._roleTail || imTail[1];
      this._stripRoleNext = true;
    } else {
      const imOnly = /<\|im_start\|>[ \t]*$/.exec(s);
      if (imOnly) {
        s = s.slice(0, imOnly.index);
        this._stripRoleNext = true;
      }
    }
    if (!s) return this._drain(false);
    s = stripSpecialTokens(s);
    const partial = /<\|[^|>\n]{0,47}$/.exec(s);
    if (partial) {
      this._specialTail = partial[0];
      s = s.slice(0, partial.index);
    }
    this.pending += s;
    return this._drain(false);
  }

  flush() {
    this._roleTail = "";
    this._stripRoleNext = false;
    if (this._specialTail) {
      const t = this._specialTail;
      this._specialTail = "";
      if (!t.startsWith("<|")) this.pending += t; // keep a lone '<', drop a cut token
    }
    return this._drain(true);
  }

  _drain(final) {
    let out = "";
    for (let guard = 0; guard < 5000; guard += 1) {
      if (this.repeated) { this.pending = ""; break; }
      const p = this.pending;
      if (!p) break;

      // A control token may have been assembled across deltas while held; strip it now.
      if (p.indexOf("<|") !== -1) {
        const imPart = /^<\|im_start\|>[ \t]*([A-Za-z]{1,9})$/.exec(p);
        if (imPart && isRolePrefix(imPart[1])) {
          if (!final) break; // wait for the rest of the role word
          this.pending = "";
          break;
        }
        const stripped = stripSpecialTokens(p);
        if (stripped !== p) {
          if (/^<\|im_start\|>/.test(p) && stripped.trim() === "") this._stripRoleNext = true;
          this.pending = stripped;
          continue;
        }
      }

      const xmlM = /<(?:antml:)?(?:tool_call|tool_calls|tool|function_calls|function_results|example|invoke|function)(?=[\s=>])[^>]*>/i.exec(p);
      const fenceM = /(?:^|\n)[ \t]*(```)/.exec(p);
      const jsonM = /(?:^|\n)[ \t]*(\{)/.exec(p);
      const idxOf = (m, offset) => (m ? m.index + offset : -1);
      const xmlStart = idxOf(xmlM, 0);
      const fenceStart = m => (fenceM ? fenceM.index + fenceM[0].length - 3 : -1);
      const fStart = fenceM ? fenceStart(fenceM) : -1;
      const jStart = jsonM ? jsonM.index + jsonM[0].length - 1 : -1;
      const candidates = [xmlStart, fStart, jStart].filter((n) => n >= 0);

      if (candidates.length === 0) {
        if (!final) {
          // Hold a trailing partial tag/fence so it is not split across deltas.
          const lt = p.lastIndexOf("<");
          if (lt >= 0 && p.indexOf(">", lt) === -1 && p.length - lt <= 32) {
            out += p.slice(0, lt);
            this.pending = p.slice(lt);
            break;
          }
          const tick = /`{1,2}$/.exec(p);
          if (tick) {
            out += p.slice(0, tick.index);
            this.pending = tick[0];
            break;
          }
        }
        out += p;
        this.pending = "";
        break;
      }

      const first = Math.min(...candidates);
      if (first > 0) {
        out += p.slice(0, first);
        this.pending = p.slice(first);
        continue;
      }

      // Candidate starts at position 0.
      if (xmlStart === 0) {
        const open = /^<((?:antml:)?[a-zA-Z_]+)([^>]*)>/.exec(p);
        const tag = (open ? open[1] : "").toLowerCase().replace(/^antml:/, "");
        if (tag === "example") {
          // Documentation wrapper: show it as text and never dispatch inside it.
          const closeEx = /<\/(?:antml:)?example\s*>/i.exec(p);
          if (!closeEx) {
            if (!final) break;
            out += p;
            this.pending = "";
            break;
          }
          const exEnd = closeEx.index + closeEx[0].length;
          out += p.slice(0, exEnd);
          this.pending = p.slice(exEnd);
          continue;
        }
        if (tag === "function" || tag === "invoke") {
          // Unwrapped Qwen XML call: <function=name>...</function> or
          // <invoke name="name">...</invoke>. Hide the whole block and collect the call
          // instead of leaking parameter text to the UI.
          const closeRe = new RegExp(`</(?:antml:)?${tag}\\s*>`, "i");
          const closeM = closeRe.exec(p);
          if (!closeM) {
            if (!final && p.length < 40000) break;
            const ex = extractToolCallsFromText(p, this.known);
            ex.toolCalls.forEach((tc) => this._add(tc));
            this.pending = "";
            break;
          }
          const fnEnd = closeM.index + closeM[0].length;
          const exFn = extractToolCallsFromText(p.slice(0, fnEnd), this.known);
          exFn.toolCalls.forEach((tc) => this._add(tc));
          this.pending = p.slice(fnEnd).replace(/^\r?\n/, "");
          continue;
        }
        const closeRe = new RegExp(`</${tag}\\s*>`, "i");
        const rest = p.slice(open ? open[0].length : 1);
        const closeM = closeRe.exec(rest);
        if (!closeM) {
          if (!final && p.length < 20000) break; // wait for the closing tag
          // Unclosed runaway tag: drop it so it cannot swallow the reply.
          const nl = p.indexOf("\n");
          this.pending = nl === -1 ? "" : p.slice(nl + 1);
          continue;
        }
        const blockEnd = (open ? open[0].length : 1) + closeM.index + closeM[0].length;
        const block = p.slice(0, blockEnd);
        const ex = extractToolCallsFromText(block, this.known);
        ex.toolCalls.forEach((tc) => this._add(tc));
        this.pending = p.slice(blockEnd);
        continue;
      }

      if (fStart === 0) {
        const nl = p.indexOf("\n");
        // Find the closing fence after the opening line.
        const afterOpen = nl === -1 ? -1 : p.indexOf("```", nl + 1);
        if (afterOpen === -1) {
          if (!final && p.length < 40000) break;
          this.pending = "";
          break;
        }
        const end = afterOpen + 3;
        const block = p.slice(0, end);
        const inner = block.replace(/^```[a-zA-Z0-9_-]*\s*/, "").replace(/```\s*$/, "");
        // XML inside a fenced block is documentation, not a call (same rule as Qwen Code).
        const ex = extractToolCallsFromText(inner, this.known, { xml: false });
        if (ex.toolCalls.length) {
          ex.toolCalls.forEach((tc) => this._add(tc));
        } else if (looksLikeToolCallFence(inner, this.known)) {
          // Unparseable tool-call fence: hide it instead of leaking raw JSON to chat.
        } else {
          out += block; // ordinary fenced code/prose: show it
        }
        this.pending = p.slice(end);
        continue;
      }

      // JSON object candidate.
      const end = findBalancedJson(p, 0);
      if (end < 0) {
        if (!final) break; // wait for the rest of the object
        if (/^\{\s*"(?:name|tool|function)"/.test(p)) { this.pending = ""; break; }
        out += p;
        this.pending = "";
        break;
      }
      const chunk = p.slice(0, end);
      let obj = null;
      try { obj = JSON.parse(chunk); } catch { obj = repairJson(chunk); }
      const tc = parseToolCallObject(obj, this.known);
      if (tc) {
        this._add(tc);
        // swallow one trailing newline so removed blocks do not leave blank gaps
        this.pending = p.slice(end).replace(/^\r?\n/, "");
      } else {
        out += chunk;
        this.pending = p.slice(end);
      }
    }
    return out;
  }
}

module.exports = {
  parseToolArgs,
  tryParseJson,
  repairJson,
  stripSpecialTokens,
  parseToolCallObject,
  extractToolCallsFromText,
  ToolCallStreamFilter,
  findBalancedJson,
  parseQwenXmlFunctions,
};
