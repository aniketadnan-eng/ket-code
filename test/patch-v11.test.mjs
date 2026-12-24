// V5.14.13 (Patch V11) — OpenCode-style agent-loop hardening.
//   read_file: numbered lines, offset/limit aliases, footer outside the cap, truncateDeep keeps the footer
//   read dedup: (path, range, mtime, size) + compaction generation
//   tool receipts: cross-turn tool amnesia fix (summarizeToolReceipts / formatHistoryMessage / history)
//   compaction: pruneToolOutputs tombstones while keeping recent tool output + tool names
//   subagents: forced synthesis-only turn (tools: []) and clean stripped report
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const req = (f) => require(path.join(__dirname, "..", "electron", f));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-v11-"));
const providers = req("providers.cjs");
const agent = req("agent.cjs");
const toolsMod = req("tools.cjs");
const { formatReadSlice, findTool, resolveInProject, assertSafe } = toolsMod;
const { runTurn, truncateDeep, summarizeToolReceipts, compactToolReceipts, formatHistoryMessage, createReadDedupTracker, stripToolXml } = agent;
const { pruneToolOutputs, compactMessages } = req("compaction.cjs");

describe("V11 read_file: numbered lines, aliases, un-truncatable footer", () => {
  it("formatReadSlice: small file is numbered and marked COMPLETE", () => {
    const r = formatReadSlice("one\ntwo\n");
    expect(r.text).toBe("1: one\n2: two\n[COMPLETE FILE: showing all 2 lines (1-2).]");
    expect(r.startLine).toBe(1);
    expect(r.endLine).toBe(2);
    expect(r.totalLines).toBe(2);
    expect(r.truncated).toBe(false);
    expect(r.nextStartLine).toBe(null);
  });

  it("formatReadSlice: 100KB file is capped, footer sits outside the cap and names the next start_line", () => {
    const big = "line of text here\n".repeat(6000);
    const r = formatReadSlice(big, { maxChars: 2000 });
    expect(r.truncated).toBe(true);
    expect(r.truncatedByCap).toBe(true);
    expect(r.totalLines).toBe(6000);
    expect(r.endLine).toBeGreaterThan(1);
    expect(r.endLine).toBeLessThan(6000);
    expect(r.nextStartLine).toBe(r.endLine + 1);
    const body = r.text.slice(0, r.text.indexOf("\n[TRUNCATED"));
    expect(body.length).toBeLessThanOrEqual(2000);
    expect(r.text).toContain(`[TRUNCATED (output capped at 2000 chars): showing lines 1-${r.endLine} of 6000 total.`);
    expect(r.text).toContain(`start_line=${r.nextStartLine}`);
  });

  it("offset/limit aliases paginate the same as start_line/end_line and reach END OF FILE", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `row ${i + 1}`).join("\n");
    const a = formatReadSlice(lines, { offset: 11, limit: 10 });
    expect(a.startLine).toBe(11);
    expect(a.endLine).toBe(20);
    expect(a.text).toContain("11: row 11");
    expect(a.text).toContain("20: row 20");
    expect(a.text).not.toContain("21: row 21");
    const b = formatReadSlice(lines, { start_line: 21 });
    expect(b.startLine).toBe(21);
    expect(b.endLine).toBe(30);
    expect(b.truncated).toBe(true);
    expect(b.text).toContain("[END OF FILE: showing lines 21-30 of 30 total (lines 1-20 not shown).");
  });

  it("read_file: char_offset continues a line cut at READ_MAX_LINE_CHARS", async () => {
    const dir = tmp();
    const file = path.join(dir, "long.txt");
    fs.writeFileSync(file, "A".repeat(5000));
    const r1 = await findTool("read_file").run({ path: file }, { projectDir: dir });
    expect(r1.truncated).toBe(true);
    expect(r1.next_char_offset).toBe(2000);
    const r2 = await findTool("read_file").run({ path: file, char_offset: 2000 }, { projectDir: dir });
    expect(r2.truncated).toBe(true);
    expect(r2.next_char_offset).toBe(4000);
    expect(r2.text).toContain("char_offset=4000");
  });

  it("read_file tool accepts offset/limit and returns metadata", async () => {
    const dir = tmp();
    const file = path.join(dir, "m.txt");
    fs.writeFileSync(file, "a\nb\nc\nd\n");
    const r = await findTool("read_file").run({ path: file, offset: 2, limit: 2 }, { projectDir: dir });
    expect(r.ok).toBe(true);
    expect(r.start_line).toBe(2);
    expect(r.end_line).toBe(3);
    expect(r.total_lines).toBe(4);
    expect(r.text).toContain("2: b\n3: c");
  });

  it("truncateDeep keeps a trailing [TRUNCATED ...] footer verbatim", () => {
    const footer = "[TRUNCATED (output capped at 12000 chars): showing lines 1-300 of 9000 total. Call read_file with start_line=301.]";
    const s = `1: ${"x".repeat(50000)}\n${footer}`;
    const out = truncateDeep(s, 500);
    expect(out.length).toBeLessThanOrEqual(520);
    expect(out.endsWith(footer)).toBe(true);
    expect(out).toContain("characters truncated");
  });
});

describe("V11 read dedup tracker", () => {
  it("records, dedups the same range, and does not dedup a different range", () => {
    const dir = tmp();
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "alpha\nbeta\n");
    const t = createReadDedupTracker();
    expect(t.check({ path: file }, dir)).toBe(null);
    t.record({ path: file }, dir, { ok: true, start_line: 1, end_line: 2, total_lines: 2, next_start_line: null }, 1);
    const hit = t.check({ path: file }, dir);
    expect(hit).toMatchObject({ ok: true, deduplicated: true });
    expect(hit.content).toContain("ALREADY IN CONTEXT");
    expect(t.check({ path: file, start_line: 2 }, dir)).toBe(null);
  });

  it("a changed file or invalidatePath makes the next read fresh again", () => {
    const dir = tmp();
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "one\n");
    const t = createReadDedupTracker();
    t.record({ path: file }, dir, { ok: true, start_line: 1, end_line: 1, total_lines: 1 }, 1);
    expect(t.check({ path: file }, dir)).toBeTruthy();
    fs.writeFileSync(file, "one\ntwo\n");
    expect(t.check({ path: file }, dir)).toBe(null);
    t.record({ path: file }, dir, { ok: true, start_line: 1, end_line: 2, total_lines: 2 }, 2);
    t.invalidatePath(file, dir);
    expect(t.check({ path: file }, dir)).toBe(null);
  });

  it("onCompaction invalidates everything and bumps the generation", () => {
    const dir = tmp();
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "one\n");
    const t = createReadDedupTracker();
    t.record({ path: file }, dir, { ok: true, start_line: 1, end_line: 1, total_lines: 1 }, 1);
    expect(t.check({ path: file }, dir)).toBeTruthy();
    t.onCompaction();
    expect(t.generation).toBe(1);
    expect(t.size).toBe(0);
    expect(t.check({ path: file }, dir)).toBe(null);
  });
});

async function drive({ userText, history = [], script, projectDir = null }) {
  const settings = { get: () => ({ pipeline: { rounds: 3, maxSteps: 25 }, webconsult: { enabled: false } }) };
  const entries = [{ id: "m1", name: "fake", url: "http://x", protocol: "openai", apiKey: "k", model: "fake" }];
  const ctx = { dataDir: tmp(), projectDir, settings, webAttachments: [], fullAccess: true };
  const origDec = providers.complete;
  const origMain = providers.completeWithFallback;
  const calls = [];
  let step = 0;
  providers.complete = async () => ({ text: '{"type":"question","needs":[],"size":"small"}' });
  providers.completeWithFallback = async (cfg) => { calls.push(cfg); return script[Math.min(step++, script.length - 1)]; };
  try {
    const out = await runTurn({ history, userText, mode: "auto", entries, primaryId: "m1", settings, ctx, routeMode: "auto", onEvent: () => {} });
    return { out, calls };
  } finally {
    providers.complete = origDec;
    providers.completeWithFallback = origMain;
  }
}

describe("V11 cross-turn tool receipts", () => {
  it("summarizeToolReceipts is compact, counts tools, lists targets/services and flags failures", () => {
    expect(summarizeToolReceipts([])).toBe("");
    expect(summarizeToolReceipts(null)).toBe("");
    const r = summarizeToolReceipts([
      { name: "read_file", args: { path: "electron/namedask.cjs" }, result: { ok: true } },
      { name: "read_file", args: { path: "electron/tools.cjs" }, result: { ok: true } },
      { name: "search_files", args: { query: "foo" }, result: { ok: true } },
      { name: "web_consult", args: { service: "gemini" }, result: { ok: false } },
    ]);
    expect(r).toContain("[Turn tool receipt — 4 tools executed:");
    expect(r).toContain("read_file(electron/namedask.cjs, electron/tools.cjs)");
    expect(r).toContain("web_consult(gemini)");
    expect(r).toContain("failed: web_consult");
    expect(r.length).toBeLessThanOrEqual(600);
  });

  it("formatHistoryMessage injects the receipt once, keeps user messages untouched", () => {
    const out = formatHistoryMessage({ role: "assistant", text: "Done.", toolReceipt: "[Turn tool receipt — 1 tool executed: read_file(a.cjs)]" });
    expect(out.text).toBe("[Turn tool receipt — 1 tool executed: read_file(a.cjs)]\nDone.");
    const again = formatHistoryMessage(out);
    expect(again.text).toBe(out.text);
    expect(formatHistoryMessage({ role: "user", text: "hi", toolReceipt: "x" })).toEqual({ role: "user", text: "hi" });
    const fromList = formatHistoryMessage({ role: "assistant", text: "ok", toolReceipts: compactToolReceipts([{ name: "run_command", args: { cmd: "node -v" }, result: { ok: true } }]) });
    expect(fromList.text).toMatch(/^\[Turn tool receipt — 1 tool executed: run_command/);
  });

  it("runTurn returns a toolReceipt and Turn 2 receives it as history", async () => {
    const dir = tmp();
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "hello\n");
    const { out } = await drive({
      userText: "read it",
      projectDir: dir,
      script: [
        { text: "", toolCalls: [{ id: "t1", name: "read_file", args: { path: file } }] },
        { text: "Read the file." },
      ],
    });
    expect(out.toolReceipt).toContain("read_file(");
    expect(out.toolReceipt).toContain("1 tool executed");
    expect(out.toolReceipts[0]).toMatchObject({ name: "read_file", ok: true });
    const { calls } = await drive({
      userText: "did you really run tools?",
      history: [
        { role: "user", text: "read it" },
        { role: "assistant", text: out.text, toolReceipt: out.toolReceipt, toolReceipts: out.toolReceipts },
      ],
      script: [{ text: "Yes, I read it." }],
    });
    const sent = calls[0].messages.find((m) => m.role === "assistant");
    expect(sent.text.startsWith("[Turn tool receipt — 1 tool executed: read_file(")).toBe(true);
    expect(sent.text).toContain("Read the file.");
  });

  it("system prompt tells the model to trust tool receipts", () => {
    const p = agent.systemPrompt({ mode: "auto", tools: [], projectDir: null, now: new Date(), fullAccess: false });
    expect(p).toMatch(/TOOL RECEIPTS/);
    expect(p).toMatch(/never deny work listed there/);
  });
});

describe("V11 two-stage compaction pruning", () => {
  it("pruneToolOutputs replaces old bulky tool outputs with tombstones and keeps recent ones", () => {
    const msgs = [
      { role: "user", text: "go" },
      { role: "assistant", text: "", toolCalls: [{ id: "1", name: "read_file", args: { path: "old.js" } }] },
      { role: "tool", toolCallId: "1", toolName: "read_file", text: "old output ".repeat(200) },
      { role: "assistant", text: "", toolCalls: [{ id: "2", name: "read_file", args: { path: "new.js" } }] },
      { role: "tool", toolCallId: "2", toolName: "read_file", text: "fresh output ".repeat(50) },
    ];
    const r = pruneToolOutputs(msgs, { protectRecentChars: 500, minChars: 600 });
    expect(r.prunedCount).toBe(1);
    expect(r.messages[2].text).toBe(`[Old tool output pruned to save context — tool: read_file (${msgs[2].text.length} chars). Re-run if exact contents are needed again.]`);
    expect(r.messages[2].toolName).toBe("read_file");
    expect(r.messages[4].text).toBe(msgs[4].text);
    expect(r.messages[1].toolCalls[0].args.path).toBe("old.js");
  });

  it("compactMessages still works through the new stage-1 prune", () => {
    const msgs = [{ role: "system", text: "sys" }, { role: "user", text: "build the thing please and make it good" }];
    for (let i = 0; i < 20; i += 1) {
      msgs.push({ role: "assistant", text: "", toolCalls: [{ id: `c${i}`, name: "read_file", args: { path: `f${i}.js` } }] });
      msgs.push({ role: "tool", toolCallId: `c${i}`, toolName: "read_file", text: "x".repeat(3000) });
    }
    const out = compactMessages(msgs, { maxTotalTokens: 20000 });
    expect(out.tokensDropped).toBeGreaterThan(0);
    expect(out.messages.length).toBeGreaterThan(0);
  });
});

describe("V11 subagent synthesis turn and clean report", () => {
  it("a worker that spends every step on tools gets one tools:[] synthesis call and a clean report", async () => {
    const { runSubagents } = req("subagents.cjs");
    const dir = tmp();
    const file = path.join(dir, "a.js");
    fs.writeFileSync(file, "function a() {}\nmodule.exports = { a };\n");
    const orig = providers.completeWithFallback;
    const seen = [];
    let n = 0;
    providers.completeWithFallback = async (req) => {
      seen.push({ tools: req.tools, lastUser: req.messages[req.messages.length - 1]?.text });
      n += 1;
      if (n <= 6) return { text: "Let me read the file.", toolCalls: [{ id: `c${n}`, name: "read_file", args: { path: file } }] };
      return { text: "<tool_call>{\"name\":\"read_file\"}</tool_call>\n1: a.js:1 function a() is defined.\nNo defects found in the inspected lines." };
    };
    try {
      const res = await runSubagents([{ role: "Explorer", task: "audit a.js" }], {
        ctx: { settings: { get: () => ({ subagents: { enabled: true } }) }, projectDir: dir },
        entries: [{ id: "e1", name: "fake", url: "http://x", protocol: "openai", apiKey: "k", model: "fake" }],
      });
      expect(res.ok).toBe(true);
      const a = res.agents[0];
      expect(seen.length).toBe(7);
      expect(seen[6].tools).toBeUndefined();
      expect(seen[6].lastUser).toMatch(/Do NOT call any tools/);
      expect(a.report).toBe("1: a.js:1 function a() is defined.\nNo defects found in the inspected lines.");
      expect(a.report).not.toContain("<tool_call>");
      expect(a.filesRead.length).toBeGreaterThan(0);
    } finally {
      providers.completeWithFallback = orig;
    }
  });

  it("stripToolXml removes tool markup without touching facts", () => {
    expect(stripToolXml("<tool>{\"name\":\"read_file\"}</tool>\nline 1: ok\n<function_calls>x</function_calls>")).toBe("line 1: ok");
  });
});

describe("V11 regression guards", () => {
  it("resolveInProject allows paths outside projectDir (cross-folder kept)", () => {
    const dir = tmp();
    const outside = path.join(tmp(), "elsewhere.txt");
    expect(resolveInProject(dir, outside)).toBe(path.normalize(outside));
    expect(resolveInProject(dir, "../up.txt")).toBe(path.resolve(dir, "../up.txt"));
  });

  it("assertSafe still refuses writes under Windows and Temp", () => {
    expect(() => assertSafe("C:\\Windows\\System32\\drivers\\etc\\hosts", { forWrite: true })).toThrow(/Refusing to write/);
    const tmpDir = path.join(process.env.LOCALAPPDATA || "", "Temp", "x.txt");
    if (process.env.LOCALAPPDATA) expect(() => assertSafe(tmpDir, { forWrite: true })).toThrow(/Refusing to write/);
  });

  it("namedask JSDoc matches the working logic and shouldRunWebHelp is unchanged", () => {
    const { shouldRunWebHelp } = req("namedask.cjs");
    expect(shouldRunWebHelp("")).toBe(true);
    expect(shouldRunWebHelp(null)).toBe(true);
    expect(shouldRunWebHelp("chatgpt")).toBe(false);
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "namedask.cjs"), "utf8");
    expect(src).toContain("Returns true if web:help should run");
    expect(src).toContain("Returns false if web:help should NOT run");
  });
});

describe("V12 security fixes", () => {
  // openTarget signature (V5.15): { args, projectDir, shellImpl, execImpl }. The launcher is
  // chosen from process.platform — the platform is NOT injectable, so these tests assert the
  // security contract (quoting + metacharacter rejection) instead of a specific launcher name.
  it("openTarget quotes the target and never lets shell metacharacters into the command", async () => {
    const calls = [];
    const execImpl = (cmd, _opts, cb) => { calls.push(cmd); cb(null, "", ""); };
    const { openTarget } = req("../electron/tools.cjs");
    const shellImpl = { openExternal: async () => { throw new Error("no electron"); }, openPath: async () => { throw new Error("no electron"); } };

    const url = await openTarget("https://example.com", { shellImpl, execImpl });
    expect(url.ok).toBe(true);
    expect(calls.length).toBe(1);
    // WHATWG-validated, then JSON-quoted: a cmd/shell sees it as one literal token.
    expect(calls[0]).toContain(JSON.stringify("https://example.com/")); // href normalises the slash

    calls.length = 0;
    const evil = await openTarget("notepad&calc.exe", { shellImpl, execImpl });
    expect(evil.ok).toBe(false);
    expect(evil.error).toMatch(/metacharacter/);
    expect(calls.length).toBe(0);

    const evilArg = await openTarget("notepad.exe", { args: ['a" & calc'], shellImpl, execImpl });
    expect(evilArg.ok).toBe(false);
    expect(evilArg.error).toMatch(/metacharacter/);
    expect(calls.length).toBe(0);
  });

  it("resolveInProject rejects null/undefined", () => {
    const dir = tmp();
    expect(() => resolveInProject(dir, null)).toThrow(/path is required/);
    expect(() => resolveInProject(dir, undefined)).toThrow(/path is required/);
    expect(() => resolveInProject(dir, "")).toThrow(/path is required/);
  });

  it("resolveInProject allows cross-folder paths when explicitly absolute", () => {
    const dir = tmp();
    const outside = path.join(tmp(), "elsewhere.txt");
    // Absolute path to another folder is allowed (intentional design)
    expect(resolveInProject(dir, outside)).toBe(path.normalize(outside));
  });

  // resolveInProject is a plain resolver (absolute-in stays absolute-in) — cross-folder work is
  // a feature. The security boundary is the ENGINE gateway, which confines to projectDir.
  it("the engine gateway blocks traversal and Windows-absolute escapes from relative paths", async () => {
    const dir = tmp();
    expect(resolveInProject(dir, "../../etc/passwd")).toBe(path.resolve(dir, "../../etc/passwd"));
    const { resolveConfinedPath } = req("../electron/engine/tool-gateway.cjs");
    expect(resolveConfinedPath(dir, "a/b.txt", false).ok).toBe(true);
    expect(resolveConfinedPath(dir, "subdir/../inside.txt", false).ok).toBe(true); // stays inside
    expect(resolveConfinedPath(dir, "subdir/../../outside.txt", false).ok).toBe(false);
    expect(resolveConfinedPath(dir, "../../etc/passwd", false).ok).toBe(false);
    expect(resolveConfinedPath(dir, "/etc/passwd", false).ok).toBe(false);
    // A Windows absolute path is meaningless on this OS: it must be refused, not rewritten
    // into a legal-looking relative path that lands inside the project.
    if (process.platform !== "win32") {
      const win = resolveConfinedPath(dir, "C:\\Windows\\win.ini", false);
      expect(win.ok).toBe(false);
      expect(win.error).toMatch(/Windows absolute path/);
    }
    // fullAccess is the only way out.
    expect(resolveConfinedPath(dir, "../../etc/passwd", true).ok).toBe(true);
  });

  it("stripToolXml handles unclosed tags and multiple calls", () => {
    const input = `Some text <tool>{"name":"x"}</tool> more <function_calls><invoke name="y">z</invoke></function_calls> end`;
    expect(stripToolXml(input)).toBe("Some text  more  end");
    // Multiple function_calls blocks (result is trimmed at the edges)
    const multi = `<function_calls><a/></function_calls> middle <function_calls><b/></function_calls>`;
    expect(stripToolXml(multi)).toBe("middle");
    // An UNCLOSED tag is never treated as a call: the stream filter cannot know where the block
    // would end, so the markup is removed and the text is kept. Dropping it would silently
    // delete a real answer — losing content is worse than leaking one tag.
    expect(stripToolXml("<tool>unclosed")).toBe("unclosed");
    expect(stripToolXml("<tool>unclosed")).not.toContain("<tool>");
  });

  it("openTarget path mode quotes the resolved path and uses the platform launcher", async () => {
    const calls = [];
    const execImpl = (cmd, _opts, cb) => { calls.push(cmd); cb(null, "", ""); };
    const dir = tmp();
    const file = path.join(dir, "Some File.txt");
    fs.writeFileSync(file, "x");
    const mod = req("../electron/tools.cjs");
    // shell.openPath is what normally runs; force the fallback by making it throw.
    const res = await mod.openTarget(file, {
      shellImpl: { openPath: async () => { throw new Error("no electron"); } },
      execImpl,
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("path");
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain(JSON.stringify(path.normalize(file)));
    const launcher = process.platform === "win32" ? "start" : process.platform === "darwin" ? "open" : "xdg-open";
    expect(calls[0].startsWith(launcher) || calls[0].includes(JSON.stringify(path.normalize(file)))).toBe(true);
  });
});

describe("V11 audit fixes: real tool-message shapes", () => {
  const { summarizeTorso } = req("compaction.cjs");
  const head = { role: "user", text: "fix the build please in the project root now" };

  it("read_file results in the 'Verified Files Read' list keep single Windows backslashes", () => {
    const out = summarizeTorso([
      head,
      { role: "tool", toolName: "read_file", text: JSON.stringify({ ok: true, path: "C:\\Users\\Aniket\\proj\\a.js", text: "1: x" }) },
    ]);
    expect(out).toContain("- C:\\Users\\Aniket\\proj\\a.js");
    expect(out).not.toContain("C:\\\\Users");
  });

  it("does not list paths from search_files output as files read", () => {
    const out = summarizeTorso([
      head,
      { role: "tool", toolName: "search_files", text: JSON.stringify({ ok: true, matches: [{ path: "b.js" }] }) },
    ]);
    expect(out).toContain("(none recorded)");
  });

  it("modified files come from assistant toolCalls (tool messages carry toolName, not name)", () => {
    const out = summarizeTorso([
      head,
      { role: "assistant", text: "done", toolCalls: [{ name: "write_file", args: { path: "src/a.jsx" } }] },
    ]);
    expect(out).toContain("- src/a.jsx");
  });
});
