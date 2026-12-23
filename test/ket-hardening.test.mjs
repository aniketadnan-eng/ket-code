// Ket Code hardening: follow-up context (Bug A), sampling isolation (Bug B), cloud pool (Bug D),
// streaming breakers + <tool_call> stripping (Bug C). No network: providers are stubbed.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const req = (f) => require(path.join(appRoot, "electron", f));
const providers = req("providers.cjs");
const { runTurn } = req("agent.cjs");
const pool = req("cloud-pool.cjs");
const sub = req("subagents.cjs");
const br = req("breakers.cjs");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-hard-"));

const POLY_URL = "http://127.0.0.1:8080/v1";
const POLY_MODEL = "swift-qwen4";
const body = (url, model, sampling) => providers.requestBody({ url, model, protocol: "openai", messages: [{ role: "user", text: "hi" }], sampling });

async function drive({ history = [], userText, stub, rounds = 1, ctxExtra = {}, onEvent }) {
  const settings = { get: () => ({ pipeline: { rounds, maxSteps: 25 }, webconsult: { enabled: false } }) };
  const entries = [{ id: "m1", name: "fake", url: "http://x", protocol: "openai", apiKey: "k", model: "fake" }];
  const ctx = { dataDir: tmp(), projectDir: tmp(), settings, webAttachments: [], ...ctxExtra };
  const origDec = providers.complete;
  const origMain = providers.completeWithFallback;
  const calls = [];
  providers.complete = async () => ({ text: '{"type":"question","needs":[],"size":"small"}' });
  providers.completeWithFallback = async (cfg, ev, o) => { calls.push({ cfg, messages: cfg.messages.map((m) => ({ ...m })) }); return stub(cfg, ev, o, calls.length); };
  let out;
  try {
    out = await runTurn({ history, userText, mode: "auto", entries, primaryId: "m1", settings, ctx, routeMode: "auto", onEvent });
  } finally { providers.complete = origDec; providers.completeWithFallback = origMain; }
  return { out, calls, ctx };
}

describe("Bug A: short follow-ups inherit the prior conversation", () => {
  const history = [
    { role: "user", text: "please test the sub-agents on the hello task" },
    { role: "assistant", text: "Spawned 2 sub-agents; the first one wrote hello.py." },
  ];
  for (const word of ["try", "continue", "do it", "fix it", "yes", "keep going"]) {
    it(`"${word}" with prior history sends the full history and is answered normally`, async () => {
      const { out, calls } = await drive({ history, userText: word, stub: async () => ({ text: "On it." }) });
      const texts = calls[0].messages.map((m) => m.text ?? "");
      expect(texts.some((t) => t.includes("test the sub-agents"))).toBe(true);
      expect(texts.some((t) => t.includes("wrote hello.py"))).toBe(true);
      expect(texts[texts.length - 1].startsWith(word)).toBe(true);
      expect(out.text).toBe("On it.");
      expect(out.text).not.toMatch(/not enough context/i);
    });
  }
  it("the stale role === \"bot\" branches are gone (main.cjs passes \"assistant\")", () => {
    expect(fs.readFileSync(path.join(appRoot, "electron", "agent.cjs"), "utf8")).not.toMatch(/role === "bot"/);
  });
});

describe("Bug B + C: sampling isolation (OmniRoute vs PolyStrata)", () => {
  it("OmniRoute 127.0.0.1:20128 loses every local-only field", () => {
    const b = body("http://127.0.0.1:20128/v1", "groq/qwen/qwen3.8-27b", { top_k: 20, repetition_penalty: 1.1, reasoning_budget_tokens: 512, chat_template_kwargs: { enable_thinking: false }, top_p: 0.9 });
    for (const k of ["top_k", "repetition_penalty", "reasoning_budget_tokens", "chat_template_kwargs"]) expect(k in b).toBe(false);
  });
  it("external cloud URLs lose them too, and the caller's cfg is not mutated", () => {
    const sampling = { top_k: 20, chat_template_kwargs: { enable_thinking: true } };
    const b = body("https://api.example.com/v1", "m", sampling);
    expect("top_k" in b).toBe(false);
    expect(sampling.top_k).toBe(20);
  });
  it("a qwen4 model name on a NON-8080 local port is a PolyStrata target; on :20128 with a cloud model it is not", () => {
    expect(body("http://127.0.0.1:9000/v1", "qwen4-x", undefined).presence_penalty).toBe(1.5);
    expect("top_k" in body("http://127.0.0.1:20128/v1", "groq/qwen/qwen3.8-27b", undefined)).toBe(false);
  });
  it("PolyStrata :8080 non-thinking: presence_penalty 1.5, temp 0.7, top_p 0.8, top_k 20, effort off", () => {
    const b = body(POLY_URL, POLY_MODEL, undefined);
    expect([b.presence_penalty, b.temperature, b.top_p, b.top_k, b.reasoning_effort]).toEqual([1.5, 0.7, 0.8, 20, "none"]);
    expect(b.chat_template_kwargs).toEqual({ enable_thinking: false });
  });
  it("PolyStrata :8080 thinking: presence_penalty 0, temp 1.0, top_p 0.95, top_k 20; caller cannot weaken the dials", () => {
    const b = body(POLY_URL, POLY_MODEL, { chat_template_kwargs: { enable_thinking: true }, reasoning_effort: "low", reasoning_budget_tokens: 512, presence_penalty: 0, temperature: 0.1 });
    expect([b.presence_penalty, b.temperature, b.top_p, b.top_k]).toEqual([0, 1, 0.95, 20]);
    expect([b.reasoning_effort, b.reasoning_budget_tokens]).toEqual(["low", 512]);
    expect(b.chat_template_kwargs.enable_thinking).toBe(true);
  });
});

describe("Bug D: cloud pool hardening", () => {
  const ENTRY = (id) => ({ id, name: id, url: `http://${id}.invalid/v1`, protocol: "openai", model: "m", apiKey: "" });
  const OK = { text: "const answer = 42;\nconsole.log(answer); // fine", toolCalls: [], stop: "stop" };
  const rate = () => Object.assign(new Error("HTTP 429: All 1 connection(s) credits exhausted"), { status: 429 });

  it("defaults: 60 s timeout is what a worker call receives", async () => {
    let seen = 0;
    await pool.dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("t1")], { breaker: new pool.CircuitBreaker(), gates: new Map(), callProvider: async (e, t, o) => { seen = o.timeoutMs; return OK; } });
    expect(seen).toBe(60000);
  });
  it("Gate: at most 2 run at once, starts are staggered 350 ms, the 3rd queues until a slot frees", async () => {
    let t = 0;
    const sleeps = [];
    const g = new pool.Gate({ maxConcurrent: 2, staggerMs: 350, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } });
    let active = 0, peak = 0;
    const releases = [];
    const task = (name) => g.run(async () => { active += 1; peak = Math.max(peak, active); await new Promise((r) => releases.push(r)); active -= 1; return name; });
    const ps = [task("a"), task("b"), task("c")];
    await new Promise((r) => setTimeout(r, 10));
    expect(active).toBe(2);
    expect(sleeps).toEqual([350]); // b waited out the stagger; a started at once
    releases.shift()(); // a finishes -> c may start
    await new Promise((r) => setTimeout(r, 10));
    expect(active).toBe(2);
    releases.forEach((r) => r());
    expect(await Promise.all(ps)).toEqual(["a", "b", "c"]);
    expect(peak).toBe(2);
    expect(sleeps.length).toBe(2); // c was staggered too
  });
  it("4 parallel dispatches to ONE provider never exceed 2 in flight", async () => {
    let active = 0, peak = 0;
    const opts = { breaker: new pool.CircuitBreaker(), gates: new Map(), gate: { maxConcurrent: 2, staggerMs: 5 }, callProvider: async () => { active += 1; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 25)); active -= 1; return OK; } };
    const rs = await Promise.all([1, 2, 3, 4].map(() => pool.dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("solo")], opts)));
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(peak).toBeLessThanOrEqual(2);
  });
  it("backoff is exponential with jitter inside [50%, 100%] of the cap", () => {
    expect(pool.backoffMs(0, 500, 8000, () => 1)).toBe(500);
    expect(pool.backoffMs(1, 500, 8000, () => 1)).toBe(1000);
    expect(pool.backoffMs(1, 500, 8000, () => 0)).toBe(500);
    expect(pool.backoffMs(10, 500, 8000, () => 1)).toBe(8000);
  });
  it("429 exhaustion falls back to LOCAL Qwen4 on 127.0.0.1:8080 and returns its result", async () => {
    const seen = [];
    const res = await pool.dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("c1"), ENTRY("c2")], {
      breaker: new pool.CircuitBreaker(), gates: new Map(), local: true, sleep: async () => {},
      callProvider: async (e) => { seen.push(e); if (e.id === "local-qwen4") return OK; throw rate(); },
    });
    expect(res.ok).toBe(true);
    expect(res.local).toBe(true);
    const local = seen[seen.length - 1];
    expect([local.url, local.model]).toEqual([POLY_URL, POLY_MODEL]);
    expect(res.cloudNote).toMatch(/429/);
  });
  it("without opts.local the old { fallbackToLocal: true } contract is unchanged", async () => {
    const res = await pool.dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("c1")], { breaker: new pool.CircuitBreaker(), gates: new Map(), sleep: async () => {}, callProvider: async () => { throw rate(); } });
    expect([res.ok, res.fallbackToLocal]).toEqual([false, true]);
  });
  it("local fallback that also fails still ends in fallbackToLocal with both reasons", async () => {
    const res = await pool.dispatchWorkerTask({ kind: "code", prompt: "x" }, [ENTRY("c1")], { breaker: new pool.CircuitBreaker(), gates: new Map(), local: true, sleep: async () => {}, callProvider: async () => { throw new Error("boom"); } });
    expect(res.fallbackToLocal).toBe(true);
    expect(res.reason).toMatch(/local: boom/);
  });
  it("localEntryFor prefers a configured :8080 entry, else the default PolyStrata entry", () => {
    expect(sub.localEntryFor([ENTRY("c1")]).url).toBe(POLY_URL);
    expect(sub.localEntryFor([ENTRY("c1"), { id: "mine", url: "http://127.0.0.1:8080/v1", model: "q" }]).id).toBe("mine");
  });
});

describe("Bug D: sub-agent tools stay inside the project root", () => {
  const root = path.resolve(os.tmpdir(), "proj");
  it("run_command gets cwd = projectRoot when missing or out-of-root; in-root cwd is kept", () => {
    expect(sub.pinToolArgs("run_command", { command: "dir" }, root).cwd).toBe(root);
    expect(sub.pinToolArgs("run_command", { command: "dir", cwd: ".." }, root).cwd).toBe(root);
    expect(sub.pinToolArgs("run_command", { command: "dir", cwd: path.resolve(root, "..", "x") }, root).cwd).toBe(root);
    expect(sub.pinToolArgs("run_command", { command: "dir", cwd: "src" }, root).cwd).toBe(path.join(root, "src"));
  });
  it("other tools' args pass through untouched", () => {
    expect(sub.pinToolArgs("read_file", { path: "a.txt" }, root)).toEqual({ path: "a.txt" });
  });
  it("PowerShell syntax is wrapped for cmd.exe on Windows only; plain cmd and explicit powershell are left alone", () => {
    const wrapped = sub.wrapPowerShell("Get-ChildItem -Recurse | Select-Object Name", "win32");
    expect(wrapped).toMatch(/^powershell -NoProfile -NonInteractive .*-EncodedCommand /);
    expect(Buffer.from(wrapped.split(" ").pop(), "base64").toString("utf16le")).toBe("Get-ChildItem -Recurse | Select-Object Name");
    expect(sub.wrapPowerShell("dir /b", "win32")).toBe("dir /b");
    expect(sub.wrapPowerShell("powershell -Command Get-Date", "win32")).toBe("powershell -Command Get-Date");
    expect(sub.wrapPowerShell("Get-Date", "linux")).toBe("Get-Date");
    expect(sub.pinToolArgs("run_command", { command: "$env:PATH" }, root, "win32").command).toMatch(/-EncodedCommand/);
  });
});

describe("Bug C: streaming repetition breaker (sliding tail buffer)", () => {
  const feedAll = (b, text, step = 7) => { for (let i = 0; i < text.length; i += step) if (b.feed(text.slice(i, i + step))) return i + step; return -1; };
  it("trips when a 25+ char phrase repeats 3x in a row, across small deltas", () => {
    const b = new br.RepetitionBreaker();
    const phrase = "Now I have the full picture of it. ";
    const at = feedAll(b, "Intro. " + phrase.repeat(6));
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(7 + phrase.length * 4); // stops after the 3rd copy, not after 6
    expect(b.tripped).toBe(true);
  });
  it("clean() keeps exactly one copy of the looped phrase", () => {
    const b = new br.RepetitionBreaker();
    const phrase = "The first set failed, so I retry. ";
    let text = "Start. ";
    for (let i = 0; i < 6 && !b.tripped; i += 1) { text += phrase; b.feed(phrase); }
    expect(b.clean(text)).toBe("Start. " + phrase.trimEnd());
  });
  it("does not trip on ordinary prose, short repeats, or separator lines", () => {
    const b = new br.RepetitionBreaker();
    expect(feedAll(b, "The quick brown fox jumps over the lazy dog. ".repeat(2) + "ha ha ha ha ha ha ha ha ha ha ha ha ha ha ha ha")).toBe(-1);
    expect(feedAll(new br.RepetitionBreaker(), "-".repeat(400))).toBe(-1);
    expect(feedAll(new br.RepetitionBreaker(), "| --- | --- | --- | --- | --- | --- | --- | --- |\n".repeat(4))).toBe(-1);
    expect(feedAll(new br.RepetitionBreaker(), "Short phrase, Short phrase, then something new entirely.")).toBe(-1);
  });
  it("only a fixed-size tail is kept (no growth with the reply length)", () => {
    const b = new br.RepetitionBreaker();
    for (let i = 0; i < 2000; i += 1) b.feed(`unique line number ${i} with some padding words.\n`);
    expect(b.tail.length).toBeLessThanOrEqual(br.TAIL_CHARS);
    expect(b.tripped).toBe(false);
  });
});

describe("Bug C: duplicate tool-call breaker", () => {
  it("allows 2 identical calls, blocks the 3rd with a concise hint; key order does not matter", () => {
    const d = new br.DuplicateCallBreaker();
    expect(d.check("read_file", { a: 1, b: 2 })).toBeNull();
    expect(d.check("read_file", { b: 2, a: 1 })).toBeNull();
    const blocked = d.check("read_file", { a: 1, b: 2 });
    expect(blocked.duplicateBlocked).toBe(true);
    expect(blocked.error).toMatch(/already called 2 times/);
    expect(d.check("read_file", { a: 1, b: 3 })).toBeNull(); // different args are fine
    expect(d.blocked).toBe(1);
  });
  it("a successful write re-allows identical READS but never identical writes", () => {
    const d = new br.DuplicateCallBreaker();
    d.check("read_file", { p: 1 }, true); d.check("read_file", { p: 1 }, true);
    d.check("write_file", { p: 1 }, false); d.check("write_file", { p: 1 }, false);
    d.resetReads();
    expect(d.check("read_file", { p: 1 }, true)).toBeNull();
    expect(d.check("write_file", { p: 1 }, false)).not.toBeNull();
  });
});

describe("Bug C: <tool_call> stripping when tools are off", () => {
  it("ToolCallTagFilter removes blocks even when the tags are split across deltas", () => {
    const f = new br.ToolCallTagFilter();
    const out = ["Hi <tool", "_call>{\"name\":\"x\"}</tool", "_call> there"].map((d) => f.feed(d)).join("") + f.flush();
    expect(out).toBe("Hi  there");
  });
  it("keeps a lone '<' that is not a tag", () => {
    const f = new br.ToolCallTagFilter();
    expect(f.feed("a < b and c <") + f.feed(" d") + f.flush()).toBe("a < b and c < d");
  });
  it("Ask-style turn (no tools sent): raw <tool_call> markup never reaches the UI tokens", async () => {
    const tokens = [];
    const { out } = await drive({
      userText: "what is 2+2 in the shell", ctxExtra: { toolMode: "text" },
      onEvent: (e) => { if (e.token) tokens.push(e.token); },
      stub: async (cfg, ev) => { expect(cfg.tools).toBeUndefined(); for (const d of ["Sure. <tool", "_call>{\"name\":\"run_command\"}</tool", "_call> Done."]) ev({ text: d }); return { text: "Sure.  Done." }; },
    });
    expect(tokens.join("")).not.toContain("tool_call");
    expect(tokens.join("")).toContain("Sure.");
    expect(out.text).toBe("Sure.  Done.");
  });
});

describe("Bug C: agent integration of the breakers", () => {
  it("a repetition loop aborts the stream cleanly instead of burning tokens", async () => {
    const phrase = "Now I have the full picture of the whole situation. ";
    let aborted = false;
    const { out, calls } = await drive({
      userText: "analyse this",
      stub: async (cfg, ev, o) => {
        for (let i = 0; i < 200; i += 1) {
          if (o.signal?.aborted) { aborted = true; throw Object.assign(new Error("aborted"), { aborted: true }); }
          ev({ text: phrase });
          await new Promise((r) => setImmediate(r));
        }
        return { text: phrase.repeat(200) };
      },
    });
    expect(aborted).toBe(true);
    expect(calls.length).toBe(1);
    expect(out.text).toMatch(/Stopped: the model started repeating itself/);
    expect(out.text.split("Now I have the full picture").length - 1).toBeLessThanOrEqual(2);
  });
  it("the 3rd identical tool call is blocked with a hint and the model then answers", async () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, "a.txt"), "hello");
    let sawBlock = false;
    const { out } = await drive({
      userText: "read a.txt", rounds: 6, ctxExtra: { projectDir: root },
      stub: async (cfg, ev, o, n) => {
        if (cfg.messages.some((m) => m.role === "tool" && /Blocked:/.test(m.text ?? ""))) { sawBlock = true; return { text: "Done: a.txt says hello." }; }
        return { text: "", toolCalls: [{ id: `c${n}`, name: "read_file", args: { path: "a.txt" } }] };
      },
    });
    expect(sawBlock).toBe(true);
    expect(out.toolResults.filter((t) => t.result?.duplicateBlocked).length).toBe(1);
    expect(out.text).toBe("Done: a.txt says hello.");
  });
});

describe("anti-fabrication & think-loop guards", () => {
  it("Guard A blocks narrated 'Writing foo.js' when write_file was never called", () => {
    const { ExecutionLedger, checkAntiFabrication } = require("../electron/breakers.cjs");
    const ledger = new ExecutionLedger();
    const hit = checkAntiFabrication("Writing foo.js with the new helper.", ledger, { toolsEnabled: true });
    expect(hit).not.toBeNull();
    expect(hit.guard).toBe("A");
    expect(hit.corrective).toMatch(/REJECTED:/);
    expect(hit.fallback).toBe("FAILED: Model did not execute file write tool.");
  });

  it("Guard B blocks 'All tests passed (exit code 0)' when run_command was never called", () => {
    const { ExecutionLedger, checkAntiFabrication } = require("../electron/breakers.cjs");
    const ledger = new ExecutionLedger();
    const hit = checkAntiFabrication("All tests passed (exit code 0).", ledger, { toolsEnabled: true });
    expect(hit).not.toBeNull();
    expect(hit.guard).toBe("B");
    expect(hit.corrective).toMatch(/REJECTED:/);
    expect(hit.fallback).toBe("FAILED: Command/test was not executed.");
  });

  it("Guard C surfaces SUBAGENT FAILED warning when a sub-agent fails", () => {
    const src = fs.readFileSync(path.join(__dirname, "../electron/agent.cjs"), "utf8");
    expect(src).toContain("SUBAGENT FAILED (");
    expect(src).toContain("Do NOT claim this worker succeeded.");
  });

  it("<think> repetition breaker triggers on 2 consecutive repeats of a 20+ char phrase", () => {
    const { makeStreamGuard } = require("../electron/breakers.cjs");
    const g = makeStreamGuard();
    const phrase = "Let me carefully check this step. ";
    g.onEvent({ reasoning_content: phrase });
    expect(g.tripped).toBe(false);
    g.onEvent({ reasoning_content: phrase });
    expect(g.tripped).toBe(true);
  });

  it("Auto / fullAccess auto-approves workspace run_command while blocking destructive system commands", () => {
    const { findTool, isDestructiveToolCall } = require("../electron/tools.cjs");
    const runCmd = findTool("run_command");
    const ctx = { projectDir: "C:\\Users\\Aniket\\proj", fullAccess: true };
    expect(isDestructiveToolCall(runCmd, { command: "npm test" }, ctx)).toBe(false);
    expect(isDestructiveToolCall(runCmd, { command: "format D:" }, ctx)).toBe(true);
    expect(isDestructiveToolCall(runCmd, { command: "rmdir /s /q C:\\Windows\\Temp" }, ctx)).toBe(true);
    expect(isDestructiveToolCall(runCmd, { command: "del %APPDATA%\\KetCode\\settings.json" }, ctx)).toBe(true);
  });

  it("settings defaults fullAccess=true and subagents.max=1 for sequential execution", () => {
    const { defaults } = require("../electron/settings.cjs");
    const d = defaults();
    expect(d.fullAccess).toBe(true);
    expect(d.pipeline.subagents.max).toBe(1);
  });

  it("providers.requestBody keeps thinking off and effort none by default on local PolyStrata, even with tools", () => {
    const { requestBody } = require("../electron/providers.cjs");
    const withTools = requestBody({
      url: "http://127.0.0.1:8080/v1",
      model: "swift-qwen4",
      protocol: "openai",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }],
    });
    expect(withTools.chat_template_kwargs?.enable_thinking).toBe(false);
    expect(withTools.reasoning_effort).toBe("none");

    const explicit = requestBody({
      url: "http://127.0.0.1:8080/v1",
      model: "swift-qwen4",
      protocol: "openai",
      messages: [{ role: "user", content: "hi" }],
      sampling: { reasoning_effort: "high" },
    });
    expect(explicit.chat_template_kwargs?.enable_thinking).toBe(true);
    expect(explicit.reasoning_effort).toBe("high");

    const noTools = requestBody({
      url: "http://127.0.0.1:8080/v1",
      model: "qwen4",
      protocol: "openai",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });
    expect(noTools.chat_template_kwargs?.enable_thinking).toBe(false);
    expect(noTools.reasoning_effort).toBe("none");
  });

  it("breakers.checkAntiFabrication catches raw <function_calls> XML leaks when tools are enabled", () => {
    const { checkAntiFabrication, ExecutionLedger } = require("../electron/breakers.cjs");
    const ledger = new ExecutionLedger();
    const res = checkAntiFabrication("<function_calls><invoke name=\"read_file\"/></function_calls>", ledger, { toolsEnabled: true });
    expect(res).not.toBeNull();
    expect(res.guard).toBe("XML");
    expect(checkAntiFabrication("<function_calls/>", ledger, { toolsEnabled: false })).toBeNull();
  });

  it("tasklist.cjs manages plans and agent.cjs checkTaskLoopContinuation enforces bounded 3-nudge cap", () => {
    const { createTaskList } = require("../electron/tasklist.cjs");
    const { checkTaskLoopContinuation } = require("../electron/agent.cjs");
    const tl = createTaskList();
    tl.setPlan([{ id: "1", title: "Step 1" }, { id: "2", title: "Step 2" }]);
    expect(tl.hasUnfinished()).toBe(true);
    expect(tl.formatForContext()).toContain("ACTIVE TASK PLAN:");

    expect(checkTaskLoopContinuation({ mode: "auto", taskList: tl, nudgesUsed: 0 })).toContain("TASK PLAN INCOMPLETE");
    expect(checkTaskLoopContinuation({ mode: "auto", taskList: tl, nudgesUsed: 3 })).toBeNull();

    tl.updateTask("1", "done");
    tl.updateTask("2", "blocked", "waiting");
    expect(tl.hasUnfinished()).toBe(false);
    expect(checkTaskLoopContinuation({ mode: "auto", taskList: tl, nudgesUsed: 0 })).toBeNull();
  });

  it("buildCodePacket slices line-numbered files, rejects path traversal, and caps at 10,000 chars", () => {
    const os = require("node:os");
    const { buildCodePacket } = require("../electron/tools.cjs");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-pkt-"));
    const sample = Array.from({ length: 20 }, (_, i) => `const line${i + 1} = "${"a".repeat(600)}";`).join("\n");
    fs.writeFileSync(path.join(dir, "app.js"), sample, "utf8");

    const pkt = buildCodePacket(dir, {
      question: "Why does it fail?",
      files: [{ path: "app.js", startLine: 2, endLine: 20 }],
      error_trace: "TypeError: boom",
      consult_mode: "debug",
    });
    expect(pkt).toContain("L2: const line2");
    expect(pkt.length).toBeLessThanOrEqual(10000);
    expect(() => buildCodePacket(dir, { question: "x", files: [{ path: "../../etc/passwd" }] })).toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("breakers.getFrontierEscalationHint triggers on 2 consecutive failures when web_consult is available", () => {
    const { getFrontierEscalationHint } = require("../electron/breakers.cjs");
    expect(getFrontierEscalationHint({ consecutiveFailures: 1, webConsultAvailable: true })).toBeNull();
    const hint = getFrontierEscalationHint({ consecutiveFailures: 2, webConsultAvailable: true, error: "ENOENT" });
    expect(hint).toContain("web_consult");
    expect(hint).toContain("ENOENT");
    expect(getFrontierEscalationHint({ consecutiveFailures: 2, webConsultAvailable: false })).toBeNull();
  });

  it("providers.requestBody produces deterministic byte-identical tool order across calls", () => {
    const { requestBody } = require("../electron/providers.cjs");
    const tA = { name: "write_file", description: "w", inputSchema: { type: "object" } };
    const tB = { name: "read_file", description: "r", inputSchema: { type: "object" } };
    const b1 = requestBody({ url: "http://127.0.0.1:8080/v1", model: "qwen4", protocol: "openai", messages: [{ role: "user", content: "hi" }], tools: [tA, tB] });
    const b2 = requestBody({ url: "http://127.0.0.1:8080/v1", model: "qwen4", protocol: "openai", messages: [{ role: "user", content: "hi" }], tools: [tB, tA] });
    expect(JSON.stringify(b1.tools)).toBe(JSON.stringify(b2.tools));
    expect(b1.tools[0].function.name).toBe("read_file");
  });

  it("agent.systemPrompt stays static and under 6,500 chars without volatile task-plan state", () => {
    const { systemPrompt } = require("../electron/agent.cjs");
    const s = systemPrompt({ mode: "auto", tools: [], projectDir: "C:\\proj", fullAccess: true });
    expect(s.length).toBeLessThan(6500);
    expect(s).not.toContain("ACTIVE TASK PLAN:");
  });

  it("capToolOutput leaves short text untouched and preserves head+tail on oversized output", () => {
    const { capToolOutput } = require("../electron/tools.cjs");
    expect(capToolOutput("short output", 12000)).toBe("short output");
    const big = "HEAD_MARKER_" + "x".repeat(20000) + "_TAIL_MARKER";
    const capped = capToolOutput(big, 12000);
    expect(capped.length).toBeLessThanOrEqual(12000);
    expect(capped).toContain("HEAD_MARKER_");
    expect(capped).toContain("_TAIL_MARKER");
    expect(capped).toContain("truncated ");
  });

  it("main.cjs uses lazy loaders for non-core modules", () => {
    const src = fs.readFileSync(path.join(__dirname, "../electron/main.cjs"), "utf8");
    expect(src).toContain("function getStudy()");
    expect(src).toContain("function getVoice()");
    expect(src).toContain("function getAhaboard()");
  });
});

describe("reliability fixes: subagent XML-leak failover, zero-tool fabrication guard, thinking max_tokens", () => {
  it("subagent worker receiving raw <tool_call> text retries and surfaces provider/model without leaking API keys", async () => {
    const providers = require("../electron/providers.cjs");
    const { runSubagents } = require("../electron/subagents.cjs");
    const orig = providers.completeWithFallback;
    let calls = 0;
    providers.completeWithFallback = async () => {
      calls += 1;
      return { text: "<tool_call><name>read_file</name></tool_call>", toolCalls: [] };
    };
    try {
      const res = await runSubagents(
        [{ role: "Analyst", task: "Inspect electron/agent.cjs" }],
        {
          ctx: { settings: {}, projectDir: path.join(__dirname, "..") },
          entries: [{ id: "omni-1", enabled: true, provider: "omniroute", model: "qwen3-coder", url: "http://127.0.0.1:20128/v1", apiKey: "sk-secret-key-999" }],
        }
      );
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(res.agents[0].failed).not.toContain("sk-secret-key-999");
    } finally {
      providers.completeWithFallback = orig;
    }
  });

  it("zero-tool fabrication guard triggers on audit/sub-agent requests with 0 tools, not on casual chat or Ask mode", () => {
    const { checkAntiFabrication, ExecutionLedger } = require("../electron/breakers.cjs");
    const ledger = new ExecutionLedger();
    const hit = checkAntiFabrication(
      "I audited electron/agent.cjs and found 120 lines with a bug on line 45.",
      ledger,
      { toolsEnabled: true, mode: "auto", userText: "Please audit electron/agent.cjs", toolCallsThisTurn: 0 }
    );
    expect(hit).not.toBeNull();
    expect(hit.guard).toBe("C");

    const askMode = checkAntiFabrication(
      "I audited electron/agent.cjs on line 45.",
      ledger,
      { toolsEnabled: true, mode: "ask", userText: "Please audit electron/agent.cjs", toolCallsThisTurn: 0 }
    );
    expect(askMode).toBeNull();

    const casual = checkAntiFabrication(
      "Hello! I checked in and everything is fine.",
      ledger,
      { toolsEnabled: true, mode: "auto", userText: "hello", toolCallsThisTurn: 0 }
    );
    expect(casual).toBeNull();
  });

  it("providers.cjs never inflates max_tokens for thinking; the caller budget is preserved and effort low enables thinking", () => {
    const { requestBody } = require("../electron/providers.cjs");
    const body = requestBody({
      url: "http://127.0.0.1:8080/v1/chat/completions",
      protocol: "openai",
      model: "swift-qwen4",
      messages: [{ role: "user", text: "hi" }],
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object", properties: {} } }],
      maxTokens: 512,
      sampling: { reasoning_effort: "low" },
    });
    expect(body.max_tokens).toBe(512);
    expect(body.chat_template_kwargs.enable_thinking).toBe(true);
    expect(body.tool_choice).toBe("auto");

    const thinking = requestBody({
      url: "http://127.0.0.1:8080/v1/chat/completions",
      protocol: "openai",
      model: "qwen4",
      messages: [{ role: "user", text: "hi" }],
      maxTokens: 700,
      sampling: { chat_template_kwargs: { enable_thinking: true } },
    });
    expect(thinking.max_tokens).toBe(700);
    expect(thinking.chat_template_kwargs.enable_thinking).toBe(true);
    expect(thinking.reasoning_effort).toBe("low");
  });
});

describe("web_consult inline code slices and unplanned bailout guard", () => {
  it("web_consult rejects consult_mode: review with empty files and passes inline buildCodePacket when files are supplied", async () => {
    const { findTool } = require("../electron/tools.cjs");
    const wc = findTool("web_consult");
    let called = 0;
    const ctx = {
      projectDir: path.join(__dirname, ".."),
      webConsult: { ask: async (prompt) => { called += 1; return { ok: true, service: "chatgpt", answer: prompt }; } },
    };
    const rejected = await wc.run({ question: "Review this", consult_mode: "review", files: [] }, ctx);
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("require non-empty files");
    expect(called).toBe(0);

    const okRes = await wc.run(
      { question: "Review this", consult_mode: "review", files: [{ path: "electron/breakers.cjs", startLine: 1, endLine: 10 }] },
      ctx
    );
    expect(okRes.ok).toBe(true);
    expect(called).toBe(1);
    expect(okRes.answer).toContain("electron/breakers.cjs");
  });

  it("general non-code web_consult queries without files remain allowed", async () => {
    const { findTool } = require("../electron/tools.cjs");
    const wc = findTool("web_consult");
    let called = 0;
    const ctx = {
      projectDir: path.join(__dirname, ".."),
      webConsult: { ask: async () => { called += 1; return { ok: true, service: "gemini", answer: "42" }; } },
    };
    const res = await wc.run({ question: "What is the capital of France?" }, ctx);
    expect(res.ok).toBe(true);
    expect(called).toBe(1);
  });

  it("unplanned bailout guard catches 'Want me to actually read...' after inconclusive tool call in Auto mode, silent in Ask mode or clean completions", () => {
    const { checkUnplannedBailout } = require("../electron/breakers.cjs");
    const failedTools = [{ name: "web_consult", result: { ok: false, error: "timeout" } }];
    expect(checkUnplannedBailout("That failed. Want me to actually read the file?", { mode: "auto", toolResults: failedTools })).not.toBeNull();
    expect(checkUnplannedBailout("That failed. Want me to actually read the file?", { mode: "ask", toolResults: failedTools })).toBeNull();
    expect(checkUnplannedBailout("Done! Want me to explain more?", { mode: "auto", toolResults: [{ name: "read_file", result: { ok: true } }] })).toBeNull();
  });

  it("checkUnplannedBailout catches 'Would you like me to continue and execute those remaining steps?' in Auto mode even when last tool call succeeded, and stays silent in Ask mode", () => {
    const { checkUnplannedBailout } = require("../electron/breakers.cjs");
    const okTools = [{ name: "write_file", result: { ok: true } }];
    expect(checkUnplannedBailout("I wrote 2 files. Would you like me to continue and execute those remaining steps?", { mode: "auto", toolResults: okTools })).not.toBeNull();
    expect(checkUnplannedBailout("I wrote 2 files. Would you like me to continue and execute those remaining steps?", { mode: "ask", toolResults: okTools })).toBeNull();
  });

  it("checkTaskLoopContinuation blocks premature exit when task_plan still has open steps after write_file calls", () => {
    const { checkTaskLoopContinuation } = require("../electron/agent.cjs");
    const { createTaskList } = require("../electron/tasklist.cjs");
    const tl = createTaskList();
    tl.setPlan([
      { id: "1", title: "Write file A", status: "done" },
      { id: "2", title: "Write file B", status: "done" },
      { id: "3", title: "Run tests", status: "pending" },
      { id: "4", title: "Verify output", status: "in_progress" },
    ]);
    const nudge = checkTaskLoopContinuation({ mode: "auto", fullAccess: false, taskList: tl, nudgesUsed: 0, maxNudges: 3 });
    expect(nudge).not.toBeNull();
    expect(nudge).toContain("TASK PLAN INCOMPLETE");
  });

  it("makeStreamGuard with stripToolTags: true strips <tool_call>...</tool_call> from brokenResult().text when a repetition loop trips", () => {
    const g = br.makeStreamGuard({ stripToolTags: true });
    const chunk = "<tool_call>{\"name\":\"write_file\"}</tool_call>repeating phrase here ";
    for (let i = 0; i < 20 && !g.tripped; i++) {
      g.onEvent({ text: chunk });
    }
    expect(g.tripped).toBe(true);
    const res = g.brokenResult();
    expect(res.text).not.toContain("<tool_call>");
    expect(res.text).not.toContain("</tool_call>");
  });

  it("web_generate_code tool description explicitly forbids .cjs/.mjs local source files in favor of write_file", () => {
    const { findTool } = require("../electron/tools.cjs");
    const wg = findTool("web_generate_code");
    expect(wg.description).toMatch(/\.cjs/);
    expect(wg.description).toMatch(/\.mjs/);
    expect(wg.description).toMatch(/write_file/);
  });

  it("ToolCallTagFilter strips <tool_calls>, <function_results>, <function_calls>, <invoke>, and unclosed truncated tags", () => {
    const f = new br.ToolCallTagFilter();
    const out = f.feed("Hello <tool_calls>{\"name\":\"read_file\"}</tool_calls> mid <function_results>ok</function_results> end <function_calls>x</function_calls> <invoke>y</invoke>");
    expect(out + f.flush()).toBe("Hello  mid  end  ");

    const fTrunc = new br.ToolCallTagFilter();
    const outTrunc = fTrunc.feed("Before <tool_calls>{\"name\":\"write_file\"");
    expect(outTrunc + fTrunc.flush()).toBe("Before ");
  });

  it("checkAntiFabrication catches raw <tool_calls>, <function_results>, and <invoke> when no native tool_calls were executed", () => {
    const ledger = new br.ExecutionLedger();
    for (const tag of ["<tool_calls>x</tool_calls>", "<function_results>y</function_results>", "<invoke>z</invoke>"]) {
      const fab = br.checkAntiFabrication(tag, ledger, { toolsEnabled: true, mode: "auto", userText: "do it", toolCallsThisTurn: 0 });
      expect(fab).not.toBeNull();
      expect(fab.guard).toBe("XML");
      expect(fab.corrective).toContain("Do NOT write <tool_calls> or <function_results> in plain text");
    }
  });

  it("isDestructiveCommand catches PowerShell, CMD, and Unix destructive commands anywhere in the string, and allows safe commands", () => {
    const { isDestructiveCommand, isDestructiveToolCall, findTool } = require("../electron/tools.cjs");
    expect(isDestructiveCommand("Remove-Item -Recurse -Force tmp-ket-gauntlet")).toBe(true);
    expect(isDestructiveCommand('powershell -NoProfile -Command "Remove-Item -Recurse -Force tmp-ket-gauntlet"')).toBe(true);
    expect(isDestructiveCommand("rd /s /q foo")).toBe(true);
    expect(isDestructiveCommand("rm -rf foo")).toBe(true);
    expect(isDestructiveCommand("node --test foo.test.mjs")).toBe(false);
    expect(isDestructiveCommand("Get-ChildItem")).toBe(false);

    // fullAccess: true does NOT bypass approval for destructive commands
    const runCmdTool = findTool("run_command");
    expect(isDestructiveToolCall(runCmdTool, { command: "Remove-Item -Recurse -Force tmp-ket-gauntlet" }, { fullAccess: true })).toBe(true);
  });

  it("checkPostToolTruth rejects green-test lies when last run_command failed or ran before last edit_file, and accepts passing post-edit run", () => {
    // 1) Last run_command failed (9 pass / 2 fail)
    const failRes = br.checkPostToolTruth("All 11 tests pass (green)!", {
      userPrompt: "fix and test",
      mode: "auto",
      toolResults: [
        { name: "edit_file", result: { ok: true } },
        { name: "run_command", result: { exitCode: 1, stdout: "9 pass / 2 fail" } },
      ],
    });
    expect(failRes).not.toBeNull();
    expect(failRes.guard).toBe("TRUTH_TEST");

    // 2) run_command ran BEFORE last edit_file
    const staleRes = br.checkPostToolTruth("All 11 tests pass (green)!", {
      userPrompt: "fix and test",
      mode: "auto",
      toolResults: [
        { name: "run_command", result: { exitCode: 0, stdout: "11 pass" } },
        { name: "edit_file", result: { ok: true } },
      ],
    });
    expect(staleRes).not.toBeNull();
    expect(staleRes.guard).toBe("TRUTH_TEST");

    // 3) Passing run_command AFTER last edit_file
    const okRes = br.checkPostToolTruth("All 11 tests pass (green)!", {
      userPrompt: "fix and test",
      mode: "auto",
      toolResults: [
        { name: "edit_file", result: { ok: true } },
        { name: "run_command", result: { exitCode: 0, stdout: "11 pass" } },
      ],
    });
    expect(okRes).toBeNull();
  });

  it("checkPostToolTruth rejects a draft reply that silently skips an explicitly requested web_consult", () => {
    const res = br.checkPostToolTruth("Here is my answer without consulting.", {
      userPrompt: "Please use web_consult to check this.",
      mode: "auto",
      toolResults: [{ name: "read_file", result: { ok: true } }],
    });
    expect(res).not.toBeNull();
    expect(res.guard).toBe("TRUTH_WEB_CONSULT");
  });
});
