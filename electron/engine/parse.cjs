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
const XML_TOOL_TAG_RE = /<\/?(?:tool|tool_call|tool_calls|function_calls|function_results|invoke|function=[^>\s]*|parameter=[^>\s]*)[^>]*>/gi;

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


/** Decode the small set of XML entities Qwen XML tool calls may contain. */
function decodeXmlEntities(s) {
  return String(s ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Qwen XML parameter value: keep scalars as strings (schema coercion happens later);
 *  parse JSON objects/arrays so nested arguments reach the tool correctly. */
function parseQwenParamValue(raw) {
  const s = decodeXmlEntities(String(raw ?? "")).trim();
  if (!s) return "";
  if ((s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"))) {
    try {
      const v = JSON.parse(s);
      if (v && typeof v === "object") return v;
    } catch { /* try repair */ }
    const rep = repairJson(s);
    if (rep && typeof rep === "object") return rep;
  }
  return s;
}

/**
 * Parse Qwen4 / Qwen3-Coder XML function blocks (same shape Qwen Code parses):
 *   <function=name><parameter=arg>value</parameter>...</function>
 * Returns [{ name, args }] for every function block whose name passes validNames.
 */
function parseQwenXmlFunctions(xml, validNames) {
  const known = normalizeNameSet(validNames);
  const out = [];
  const headRe = /<function\s*=\s*([A-Za-z_][A-Za-z0-9_.:-]{0,63})\s*>/gi;
  const heads = [];
  let h;
  while ((h = headRe.exec(xml))) heads.push({ name: h[1], start: h.index, bodyStart: headRe.lastIndex });
  for (let i = 0; i < heads.length; i += 1) {
    const { name, bodyStart } = heads[i];
    const nextStart = i + 1 < heads.length ? heads[i + 1].start : xml.length;
    let body = xml.slice(bodyStart, nextStart);
    const close = body.search(/<\/function\s*>/i);
    if (close >= 0) body = body.slice(0, close);
    if (known && !known.has(name)) continue;
    const args = {};
    const pRe = /<parameter\s*=\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*>([\s\S]*?)<\/parameter>/gi;
    let p;
    while ((p = pRe.exec(body))) args[p[1]] = parseQwenParamValue(p[2]);
    out.push({ name, args });
  }
  return out;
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
function extractToolCallsFromText(text, validNames) {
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
  //    Basalt / vLLM usually turn this into native tool_calls, but when a model prints it
  //    as text we parse it here (Qwen Code does the same) instead of stalling the loop.
  s = s.replace(/<tool_call>\s*([\s\S]*?)<\/tool_call>/gi, (whole, inner) => {
    if (!/<function\s*=/i.test(inner)) return whole; // JSON-style <tool_call> is handled below
    parseQwenXmlFunctions(inner, known).forEach(add);
    return "";
  });

  // Unwrapped <function=name> ... </function> (no <tool_call> wrapper).
  s = s.replace(/<function\s*=\s*[A-Za-z_][A-Za-z0-9_.:-]{0,63}\s*>[\s\S]*?<\/function>/gi, (whole) => {
    const fns = parseQwenXmlFunctions(whole, known);
    if (!fns.length) return whole;
    fns.forEach(add);
    return "";
  });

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
  // Strip leftover XML tool markup (with or without parsed calls).
  if (XML_TOOL_TAG_RE.test(out)) {
    XML_TOOL_TAG_RE.lastIndex = 0;
    out = out.replace(XML_TOOL_TAG_RE, "").replace(/\n{3,}/g, "\n\n").trim();
  }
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

      const xmlM = /<(?:tool|tool_call|tool_calls|function_calls|function_results|invoke|function=)[^>]*>/i.exec(p);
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
        const open = /^<([a-zA-Z_]+)([^>]*)>/.exec(p);
        const tag = (open ? open[1] : "").toLowerCase();
        if (tag === "function") {
          // Unwrapped Qwen XML call: <function=name>...</function>. Hide the whole
          // block and collect the call instead of leaking parameter text to the UI.
          const closeFn = /<\/function\s*>/i.exec(p);
          if (!closeFn) {
            if (!final && p.length < 40000) break;
            const ex = extractToolCallsFromText(p, this.known);
            ex.toolCalls.forEach((tc) => this._add(tc));
            this.pending = "";
            break;
          }
          const fnEnd = closeFn.index + closeFn[0].length;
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
        const ex = extractToolCallsFromText(inner, this.known);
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
