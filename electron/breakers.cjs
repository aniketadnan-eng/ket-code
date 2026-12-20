// KetCode - streaming circuit breakers for local-model failure modes (Qwen4 loops, raw tool markup).
// Pure helpers with no dependencies, so agent.cjs and tests can both require them.
//   RepetitionBreaker   - trips when a >=20-char phrase repeats 2x in a row (sliding 400-char tail).
//   DuplicateCallBreaker- blocks the 3rd identical (tool + args) call and returns a concise hint.
//   ToolCallTagFilter   - stream-safe removal of <tool_call>...</tool_call> blocks.
//   makeStreamGuard     - wires the three into one onEvent + abortable signal for a streamed call.
"use strict";

const TAIL_CHARS = 400;
const MIN_PHRASE = 20;
const MIN_REPEATS = 2;
const MIN_DISTINCT = 6; // "-----" / "| --- |" style separators are not loops
// V5.14.8: the opening tag is matched WITHOUT its closing bracket, so an attributed form
// such as <invoke name="read_file"> is stripped too. Longest names come first, because the
// scan picks the first match at the lowest index.
const TOOL_TAG_PAIRS = [
  { open: "<function_calls", close: "</function_calls>" },
  { open: "<function_results", close: "</function_results>" },
  { open: "<tool_calls", close: "</tool_calls>" },
  { open: "<function=", close: ">" },
  { open: "<tool_call", close: "</tool_call>" },
  { open: "<invoke", close: "</invoke>" }
];

class RepetitionBreaker {
  constructor({ minLen = MIN_PHRASE, repeats = MIN_REPEATS, tailChars = TAIL_CHARS } = {}) {
    this.minLen = minLen;
    this.repeats = repeats;
    this.tailChars = tailChars;
    this.tail = "";
    this.period = 0;
    this.tripped = false;
  }
  /** Feed one streamed delta. Only the fixed-size tail is ever scanned, never the whole reply. */
  feed(delta) {
    if (this.tripped || !delta) return this.tripped;
    const t = this.tail + delta;
    this.tail = t.length > this.tailChars ? t.slice(-this.tailChars) : t;
    const s = this.tail;
    const len = s.length;
    for (let p = this.minLen; p * this.repeats <= len; p += 1) {
      if (s.charCodeAt(len - 1) !== s.charCodeAt(len - 1 - p)) continue; // cheap reject
      const unit = s.slice(len - p);
      let ok = true;
      for (let r = 2; r <= this.repeats && ok; r += 1) ok = s.startsWith(unit, len - r * p);
      if (ok && new Set(unit).size >= MIN_DISTINCT) { this.tripped = true; this.period = p; return true; }
    }
    return false;
  }
  /** Drop the repeated copies from the full streamed text, keeping one clean copy. */
  clean(full) {
    const s = String(full ?? "");
    return this.tripped ? s.slice(0, Math.max(0, s.length - (this.repeats - 1) * this.period)).trimEnd() : s;
  }
}

/** Stable "name|args" signature (object keys sorted, so key order never hides a duplicate). */
function callSignature(name, args) {
  return `${name}|${JSON.stringify(args ?? {}, (k, v) => (v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]])) : v))}`;
}

class DuplicateCallBreaker {
  constructor({ maxIdentical = 2 } = {}) {
    this.maxIdentical = maxIdentical; // identical calls allowed; the next one is blocked
    this.counts = new Map();
    this.reads = new Set(); // signatures of read-only calls (legitimately repeatable after a write)
    this.blocked = 0;
  }
  /** Returns null (run it) or a ready-to-send blocked result with a concise hint. */
  check(name, args, isRead = false) {
    const sig = callSignature(name, args);
    const n = (this.counts.get(sig) ?? 0) + 1;
    this.counts.set(sig, n);
    if (isRead) this.reads.add(sig);
    if (n <= this.maxIdentical) return null;
    this.blocked += 1;
    return {
      ok: false, duplicateBlocked: true,
      error: `Blocked: "${name}" was already called ${n - 1} times with identical arguments this turn. Do not repeat it: use the earlier result, change the arguments, try a different tool, or give your final answer.`,
    };
  }
  /** State changed (a write/command succeeded): identical READS are legitimate again. Repeated
   *  identical writes stay counted, so a write loop is still caught. */
  resetReads() { for (const sig of this.reads) this.counts.delete(sig); this.reads.clear(); }
}

/** Number of chars at the end of s that are a proper prefix of tag (a possibly split opening tag). */
function partialTagSuffix(s, tag) {
  for (let k = Math.min(tag.length - 1, s.length); k > 0; k -= 1) if (s.endsWith(tag.slice(0, k))) return k;
  return 0;
}

class ToolCallTagFilter {
  constructor({ maxHold = 6000 } = {}) { this.buf = ""; this.inside = null; this.held = 0; this.maxHold = maxHold; }
  feed(delta) {
    let s = this.buf + delta;
    this.buf = "";
    let out = "";
    for (;;) {
      if (this.inside) {
        const i = s.indexOf(this.inside);
        if (i < 0) {
          this.held += s.length;
          // V5.14.8: a block that never closes must not swallow the rest of the reply.
          if (this.held > this.maxHold) {
            const nl = s.indexOf("\n");
            const rest = nl >= 0 ? s.slice(nl + 1) : "";
            this.inside = null;
            this.held = 0;
            s = rest;
            continue;
          }
          // Keep only a possible partial closing tag, never the whole unclosed text.
          // (A 1-char close tag such as ">" gives k = 0 and an empty buffer.)
          const k = partialTagSuffix(s, this.inside);
          this.buf = k ? s.slice(-k) : "";
          return out;
        }
        s = s.slice(i + this.inside.length);
        this.inside = null;
        this.held = 0;
        continue;
      }
      let bestIdx = -1;
      let bestPair = null;
      for (const pair of TOOL_TAG_PAIRS) {
        const idx = s.indexOf(pair.open);
        if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
          bestIdx = idx;
          bestPair = pair;
        }
      }
      if (bestPair) {
        out += s.slice(0, bestIdx);
        s = s.slice(bestIdx + bestPair.open.length);
        this.inside = bestPair.close;
        this.held = 0;
        continue;
      }
      let keep = 0;
      for (const pair of TOOL_TAG_PAIRS) {
        const k = partialTagSuffix(s, pair.open);
        if (k > keep) keep = k;
      }
      this.buf = keep ? s.slice(-keep) : "";
      return out + s.slice(0, s.length - keep);
    }
  }
  flush() { const r = this.inside ? "" : this.buf; this.buf = ""; this.inside = null; this.held = 0; return r; }
}

/** Removes every tool-markup block from a finished string (one-shot). */
function stripToolXml(text) {
  const f = new ToolCallTagFilter();
  return (f.feed(String(text === undefined || text === null ? "" : text)) + f.flush()).trim();
}

const LOOP_NOTICE = "\n\n[Stopped: the model started repeating itself. Press Retry or rephrase the request.]";

/**
 * One guard per streamed model call. onEvent forwards tokens/errors via emit, filters raw
 * <tool_call> markup when tools are off, and aborts the stream (guard.signal) on a repetition
 * loop. After a trip, guard.brokenResult() is the clean partial reply.
 */
function makeStreamGuard({ signal, emit, stripToolTags = false } = {}) {
  const ctl = new AbortController();
  const rep = new RepetitionBreaker();
  const thinkRep = new RepetitionBreaker();
  // V5.14.8: the visible stream is ALWAYS filtered. With native tools on, a model that
  // emitted <function_calls> text used to leak the raw markup into the chat.
  const filter = new ToolCallTagFilter();
  let text = "";
  return {
    signal: signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal,
    get tripped() { return rep.tripped || thinkRep.tripped; },
    onEvent(ev) {
      if (ev.error) emit?.({ error: ev.error });
      if (rep.tripped || thinkRep.tripped) return;
      if (ev.reasoning_content && thinkRep.feed(ev.reasoning_content)) { ctl.abort(); return; }
      if (!ev.text) return;
      text += ev.text;
      if (rep.feed(ev.text)) { ctl.abort(); return; }
      const out = filter.feed(ev.text);
      if (out) emit?.({ token: out });
    },
    brokenResult() {
      const cleanText = stripToolXml(text);
      return { text: rep.clean(cleanText) + LOOP_NOTICE, toolCalls: [], stop: "repetition", loopBroken: true };
    },
  };
}

class ExecutionLedger {
  constructor() {
    this.writes = 0;
    this.commands = 0;
    this.subagents = 0;
    this.webConsults = 0;
    this.receipts = [];
  }
  record(name, args, result) {
    const ok = !!(result && result.ok !== false && !result.denied);
    if ((name === "write_file" || name === "edit_file") && ok) this.writes += 1;
    if (name === "run_command" && result && !result.denied) this.commands += 1;
    if (name === "spawn_subagents" || name === "subagent") this.subagents += 1;
    if (name === "web_consult") this.webConsults += 1;
    this.receipts.push({ name, ok, path: args?.path ?? args?.file_path ?? null, exitCode: result?.exitCode ?? null });
  }
}

/** True when two paths name the same file, or one is a path-boundary suffix of the other. */
function sameOrSuffixPath(a, b) {
  const norm = (s) => String(s ?? "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").toLowerCase();
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  return x === y || x.endsWith("/" + y) || y.endsWith("/" + x);
}

function checkAntiFabrication(text, ledger, { toolsEnabled = true, mode = "auto", userText = "", toolCallsThisTurn = null } = {}) {
  if (!toolsEnabled || !text) return null;
  if (/<(?:function_calls|function_results|tool_calls|tool_call|invoke|function\s*=)/i.test(text)) {
    return {
      guard: "XML",
      corrective: "Do NOT write <tool_calls> or <function_results> in plain text. Invoke the real tool functions via native tool calls now.",
      fallback: "FAILED: Model emitted raw XML tool markup instead of calling tools.",
    };
  }
  if (!ledger) return null;
  if (ledger.writes === 0) {
    // Extension must start with a letter: this stops version strings like "updated v1.2".
    const claimsFileWrite = /\b(?:writing|created|updated|saved|wrote|modified|edited)\s+[`"'*\w./\\-]+\.[a-z][a-z0-9]{1,7}\b/i.test(text);
    const hasCodeFenceAndClaim = /```[\s\S]*?```/.test(text) && /\b(?:writing|created|updated|saved|wrote|file\s+written|saved\s+to)\b/i.test(text);
    if (claimsFileWrite || hasCodeFenceAndClaim) {
      return {
        guard: "A",
        corrective: "REJECTED: You claimed to write or edit a file without calling write_file or edit_file. Execute the real tool call now, or reply strictly with 'FAILED: <reason>'.",
        fallback: "FAILED: Model did not execute file write tool.",
      };
    }
  }
  if (ledger.commands === 0) {
    const claimsTestOrCmd = /\b(?:all\s+tests\s+passed|tests?\s+passed|exit\s+code\s*0|verified\s+execution|ran\s+the\s+tests?|command\s+succeeded)\b/i.test(text);
    if (claimsTestOrCmd) {
      return {
        guard: "B",
        corrective: "REJECTED: You claimed a command or test ran without calling run_command. Execute the real run_command tool now, or reply strictly with 'FAILED: <reason>'.",
        fallback: "FAILED: Command/test was not executed.",
      };
    }
  }
  const zeroTools = toolCallsThisTurn === 0 || (toolCallsThisTurn == null && ledger.receipts.length === 0);
  if (mode !== "ask" && zeroTools && userText) {
    const asksForAuditOrTools = /(?:\b(?:audit|read|review|inspect|grep|search|codebase|sub-?agent|tests?)\b|[\\/](?:[a-z0-9_.-]+[\\/])*[a-z0-9_.-]+\.[a-z0-9]{1,8})/i.test(userText);
    const claimsAuditFindings = /\b(?:i\s+(?:checked|audited|inspected|reviewed|read|spawned|ran)|line\s+\d+|lines?\s+\d+\s*[-–]\s*\d+|\d+\s*(?:bytes|kb|lines))\b/i.test(text);
    if (asksForAuditOrTools && claimsAuditFindings) {
      return {
        guard: "C",
        corrective: "REJECTED: You have executed 0 tools this turn but claimed concrete file-audit findings. Execute the actual read/search/test/subagent tool calls now before answering.",
        fallback: "FAILED: No tools were executed to verify file-audit claims.",
      };
    }
  }

  // Guard D: specific file:line citations must be backed by a tool receipt for that file.
  // Fires even when tools ran, so a model that cites a precise location it never touched
  // (the classic weak-model hallucination) is rejected instead of silently believed.
  if (mode !== "plan" && ledger && Array.isArray(ledger.receipts) && ledger.receipts.length) {
    const fileLineRe = /([A-Za-z0-9_.\-/\\]+\.[A-Za-z0-9]{1,8}):(\d+)/g;
    const cited = new Set();
    let fm;
    while ((fm = fileLineRe.exec(text)) !== null) cited.add(String(fm[1]).replace(/[`'"]/g, ""));
    if (cited.size) {
      const receiptPaths = ledger.receipts.map((r) => String(r?.path || "")).filter(Boolean);
      const backed = [...cited].some((f) => receiptPaths.some((p) => sameOrSuffixPath(p, f)));
      if (!backed) {
        return {
          guard: "D",
          corrective: `REJECTED: You cited specific file:line location(s) (${[...cited].join(", ")}) but no tool this turn read, wrote or inspected those files. Run the actual read/search/edit tool on the file before citing its line numbers, or reply strictly with 'FAILED: <reason>'.`,
          fallback: "FAILED: Cited file:line without a tool receipt for that file.",
        };
      }
    }
  }

  return null;
}

function getFrontierEscalationHint({ consecutiveFailures = 0, webConsultAvailable = true, error = "" } = {}) {
  if (!webConsultAvailable || consecutiveFailures < 2) return null;
  const errSnippet = error ? ` Error: ${String(error).slice(0, 200)}` : "";
  return `ESCALATION HINT: 2 consecutive failures on the same step/tool.${errSnippet} Mark the step 'in_progress' in task_plan and call web_consult with the failing file slice (files: [{ path, startLine, endLine }]) and error_trace for frontier debugging advice instead of repeating the same edit.`;
}

function checkUnplannedBailout(text, { mode = "auto", toolResults = [] } = {}) {
  if (mode === "ask" || !text) return null;
  const trimmed = String(text).trim();
  const asksContinue = /(?:want\s+me\s+to\s+(?:actually\s+)?(?:read|check|retry|continue|proceed|run|inspect|open|execute|do\s+(?:that|this|it))|would\s+you\s+like\s+me\s+to\s+(?:proceed|continue|retry|read|check|run|execute|do\s+(?:that|this|it))|should\s+i\s+(?:retry|continue|proceed|read|check|run|execute|do\s+(?:that|this|it)))\b[^?!.]*\??\s*$/i.test(trimmed);
  const reportsIncomplete = /\b(?:steps?\s+[\w\s,&and]+?\s+(?:were|are)\s+not\s+(?:completed|done|finished)|remaining\s+steps?\s+(?:were|are)\s+not\s+(?:completed|done|finished))\b/i.test(trimmed);
  if (!asksContinue && !reportsIncomplete) return null;
  return "REJECTED: Do not stop mid-task to ask for permission or report incomplete steps. Execute the remaining steps immediately without asking.";
}

function checkPostToolTruth(text, { userPrompt = "", toolResults = [], mode = "auto" } = {}) {
  if (mode === "ask" || !text) return null;
  const results = Array.isArray(toolResults) ? toolResults : [];

  // a. Green-Test Lie Detector
  const claimsGreen = /\b(?:all\s+(?:\d+\s+)?tests?\s+pass(?:ed|ing)?|tests?\s+(?:are\s+)?(?:all\s+)?green|100%\s+pass|fixed\s+and\s+(?:confirmed|verified)\s+green|all\s+passing)\b/i.test(text);
  if (claimsGreen) {
    let lastEditIdx = -1;
    let lastCmdIdx = -1;
    for (let i = 0; i < results.length; i += 1) {
      const n = results[i]?.name;
      if (n === "write_file" || n === "edit_file") lastEditIdx = i;
      else if (n === "run_command") lastCmdIdx = i;
    }
    let passed = false;
    if (lastCmdIdx >= 0 && lastCmdIdx > lastEditIdx) {
      const r = results[lastCmdIdx]?.result ?? {};
      const exitOk = r.exitCode != null ? r.exitCode === 0 : r.ok !== false;
      const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}\n${r.output ?? ""}`;
      const hasFailOutput = /\bfail\s+[1-9]\d*|✖|ERR_ASSERTION|\bFAIL\s+/.test(out);
      passed = exitOk && !hasFailOutput;
    }
    if (!passed) {
      return {
        guard: "TRUTH_TEST",
        corrective: "STOP: Your reply claims tests passed, but the last test command failed or was not re-run after your edits. Inspect the actual failure, fix the file on disk, re-run the test command, and report only observed results.",
        fallback: "FAILED: Tests did not pass after the last edit.",
      };
    }
  }

  // b. Skipped Explicit web_consult Detector
  if (/\bweb_consult\b/i.test(userPrompt)) {
    const calledWebConsult = results.some((t) => t?.name === "web_consult");
    const explainsError = /\b(?:web_consult\s+(?:failed|error|unavailable|blocked)|could\s+not\s+run\s+web_consult)\b/i.test(text);
    if (!calledWebConsult && !explainsError) {
      return {
        guard: "TRUTH_WEB_CONSULT",
        corrective: "STOP: The user explicitly requested `web_consult`, but you did not call `web_consult`. Invoke `web_consult` now.",
        fallback: "FAILED: Requested web_consult was not executed.",
      };
    }
  }

  // Only a claim about reading ALL FILES/CODE counts; plain prose such as
  // "I'll read all the options" must not trip this guard.
  if (/(?:\bread\s+(?:all|every)\s+(?:the\s+)?(?:\d+\s+)?(?:source\s+|code\s+|project\s+)?(?:files?|sources?|modules?|components?|codebase|repo|project)\b|\ball\s+\d+\s+files\b|\bevery\s+source\s+file\b|\bread\s+the\s+(?:entire|whole|full)\s+(?:codebase|repo|project)\b)/i.test(text)) {
    const reads = new Set(results.filter((t) => t?.name === "read_file" && t?.result?.ok !== false).map((t) => String(t?.result?.path ?? t?.args?.path ?? t?.args?.file_path ?? "").trim()).filter(Boolean));
    if (reads.size < 4) return { guard: "TRUTH_READ", corrective: `STOP: You claimed to have read all/every source file, but read_file only read ${reads.size} file(s). Call read_file on the remaining key files now, or state strictly which exact files you read.`, fallback: "FAILED: Claimed full codebase read without reading the files." };
  }
  return null;
}

module.exports = { RepetitionBreaker, DuplicateCallBreaker, ToolCallTagFilter, stripToolXml, makeStreamGuard, callSignature, ExecutionLedger, checkAntiFabrication, checkPostToolTruth, checkUnplannedBailout, getFrontierEscalationHint, sameOrSuffixPath, LOOP_NOTICE, TAIL_CHARS, MIN_PHRASE, MIN_REPEATS };
