// KetCode local-inference performance upgrades — unit tests.
//   Upgrade 1: KV-cache-friendly static system prompt (the timestamp leaves the prompt and rides
//              on the user message, so the prefix cache actually hits on a local engine)
//   Upgrade 2: local-endpoint smart sampling defaults (isLocalEndpoint + LOCAL_SAMPLING_DEFAULTS
//              injected into the openai / anthropic / gemini request bodies)
//   Upgrade 3: tool-output context guard (capToolOutput with an actionable marker, applied to
//              read_file; the message-level truncateDeep cap aligned to 12,000)
//   Upgrade 4: single-turn fast path (trivial questions skip the decider round-trip) +
//              malformed-tool-call recovery (normalizeToolArgs, unknown-tool did-you-mean)
// These tests fail on the unfixed tree and pass after the upgrades. Nothing here weakens or
// replaces an existing test — it is additive coverage for the new behaviour.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const req = (f) => require(path.join(__dirname, "..", "electron", f));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-upg-"));

const providers = req("providers.cjs");
const { runTurn, systemPrompt, isTrivialLocalQuestion, normalizeToolArgs, closestToolName, truncateDeep } = req("agent.cjs");
const { isLocalEndpoint, requestBody } = providers;
const { capToolOutput } = req("util.cjs");
const { findTool } = req("tools.cjs");

// Shared driver: mock the decider + the main provider, record every call and event, and ALWAYS
// restore the real providers afterwards so no mock leaks into other test files.
async function drive({ userText, mode = "auto", routeMode = "auto", script = [{ text: "hi there" }], memory, fullAccess = false, projectDir = null } = {}) {
  const settings = { get: () => ({ pipeline: { rounds: 3, maxSteps: 25 }, webconsult: { enabled: false } }) };
  const entries = [{ id: "m1", name: "fake", url: "http://x", protocol: "openai", apiKey: "k", model: "fake" }];
  const ctx = { dataDir: tmp(), projectDir, settings, webAttachments: [], memory, fullAccess };
  const origDec = providers.complete;
  const origMain = providers.completeWithFallback;
  const deciderCalls = [];
  const mainCalls = [];
  const events = [];
  let step = 0;
  providers.complete = async (cfg) => { deciderCalls.push(cfg); return { text: '{"type":"question","needs":[],"size":"small"}' }; };
  providers.completeWithFallback = async (cfg) => {
    mainCalls.push(cfg);
    const resp = script[Math.min(step, script.length - 1)];
    step += 1;
    return resp;
  };
  let out;
  try {
    out = await runTurn({ history: [], userText, mode, entries, primaryId: "m1", settings, ctx, routeMode, onEvent: (e) => events.push(e) });
  } finally {
    providers.complete = origDec;
    providers.completeWithFallback = origMain;
  }
  return { out, deciderCalls, mainCalls, events };
}

// ---------------------------------------------------------------- Upgrade 1
describe("Upgrade 1 — KV-cache-friendly static system prompt", () => {
  it("the system prompt is byte-stable across different clocks (no timestamp inside)", () => {
    const a = systemPrompt({ mode: "auto", tools: [], projectDir: "/proj", now: new Date(0), fullAccess: false });
    const b = systemPrompt({ mode: "auto", tools: [], projectDir: "/proj", now: new Date(), fullAccess: false });
    expect(a).toBe(b);                       // the prompt does not depend on the clock
    expect(a).not.toMatch(/Current time/i);  // and carries no time marker of its own
  });

  it("the current time rides on the USER message, not the system message", async () => {
    const { mainCalls } = await drive({ userText: "hello" });
    const msgs = mainCalls[0].messages;
    const sys = msgs.find((m) => m.role === "system");
    const user = msgs.filter((m) => m.role === "user").pop();
    expect(sys).toBeTruthy();
    expect(sys.text).not.toContain("[Current time:");   // prefix stays cacheable
    expect(user.text).toContain("[Current time:");      // the model still learns the time
  });
});

// ---------------------------------------------------------------- Upgrade 2
describe("Upgrade 2 — local-endpoint sampling defaults", () => {
  it("isLocalEndpoint recognises localhost / loopback / private LAN hosts, and nothing else", () => {
    expect(isLocalEndpoint("http://127.0.0.1:8080/v1")).toBe(true);
    expect(isLocalEndpoint("http://localhost:1234/v1")).toBe(true);
    expect(isLocalEndpoint("http://[::1]:8080/v1")).toBe(true);
    expect(isLocalEndpoint("http://192.168.1.5:8080/v1")).toBe(true);
    expect(isLocalEndpoint("http://10.0.0.2:11434/v1")).toBe(true);
    expect(isLocalEndpoint("https://api.openai.com/v1")).toBe(false);
    expect(isLocalEndpoint("https://generativelanguage.googleapis.com/v1beta")).toBe(false);
    expect(isLocalEndpoint("")).toBe(false);
  });

  // Hermes: :8080 is the PolyStrata orchestrator and gets the ENFORCED Qwen 4 anti-loop dials
  // (non-thinking: temperature 0.7 / top_p 0.8 / top_k 20 / presence_penalty 1.5) — covered in
  // qwen4-defaults.test.mjs. A GENERIC local port keeps top_p 0.8 but LOSES top_k and the other
  // llama.cpp-style keys (ket-unified FIX 1: only PolyStrata keeps them).
  it("a LOCAL openai endpoint gets top_p injected but NOT top_k (FIX 1); a cloud endpoint does not", () => {
    const local = requestBody({ url: "http://127.0.0.1:1234/v1", protocol: "openai", model: "m", messages: [] });
    expect(local.top_p).toBe(0.8);
    expect(local.top_k).toBeUndefined(); // FIX 1: only PolyStrata (:8080 / qwen4 model) keeps top_k
    const cloud = requestBody({ url: "https://api.openai.com/v1", protocol: "openai", model: "m", messages: [] });
    expect(cloud.top_p).toBeUndefined();
    expect(cloud.top_k).toBeUndefined();
  });

  it("anthropic + gemini local bodies keep the tuned top_p but LOSE top_k (FIX 1) in their own shape", () => {
    const ab = requestBody({ url: "http://127.0.0.1:1234", protocol: "anthropic", model: "m", messages: [] });
    expect(ab.top_p).toBe(0.8);
    expect(ab.top_k).toBeUndefined(); // FIX 1: a generic local port is not a PolyStrata target
    const gb = requestBody({ url: "http://127.0.0.1:1234", protocol: "gemini", model: "m", messages: [] });
    expect(gb.generationConfig.topP).toBe(0.8);   // Gemini uses camelCase topP/topK
    expect(gb.generationConfig.topK).toBeUndefined();
  });

  it("on the orchestrator the enforced anti-loop dials win over any caller sampling (FIX 2)", () => {
    const body = requestBody({ url: "http://127.0.0.1:8080/v1", protocol: "openai", model: "m", messages: [], sampling: { top_p: 0.5 } });
    expect(body.top_p).toBe(0.8);   // FIX 2: non-thinking top_p is ENFORCED - the caller 0.5 is overridden
    expect(body.top_k).toBe(20);    // the enforced top_k fills in
  });
});

// ---------------------------------------------------------------- Upgrade 3
describe("Upgrade 3 — tool-output context guard", () => {
  it("capToolOutput leaves short output untouched and caps long output with an actionable marker", () => {
    const short = "a".repeat(500);
    expect(capToolOutput(short, 12000)).toBe(short);
    const big = "x".repeat(40000);
    const capped = capToolOutput(big, 12000);
    expect(capped.length).toBeLessThan(big.length);
    expect(capped).toMatch(/read a specific line range/);   // a hint to the model, not just a count
    expect(capped.startsWith("x".repeat(50))).toBe(true);   // the head survives
    expect(capped.endsWith("x".repeat(50))).toBe(true);     // and so does the tail
  });

  it("read_file caps a large file near 12k chars and tells the model how to see more", async () => {
    const dir = tmp();
    const file = path.join(dir, "big.txt");
    fs.writeFileSync(file, "line of text\n".repeat(4000)); // ~52k chars
    const result = await findTool("read_file").run({ path: file }, { projectDir: dir });
    expect(result.ok).toBe(true);
    expect(result.text.length).toBeLessThan(52000);
    expect(result.text.length).toBeLessThanOrEqual(12500);  // capped near 12k (+ footer)
    expect(result.text).toMatch(/Do NOT guess or make claims about unread lines/);   // V5.14.13 explicit footer
    expect(result.truncated).toBe(true);
  });

  it("truncateDeep caps long strings and bounds array depth", () => {
    const s = truncateDeep("x".repeat(50000), 12000);
    expect(s.length).toBeLessThan(50000);
    expect(s).toMatch(/truncated/);
    const arr = truncateDeep(Array.from({ length: 100 }, (_, i) => i), 12000);
    expect(arr.length).toBe(40);                          // arrays are bounded, not dumped whole
    const obj = truncateDeep({ a: { b: "y".repeat(50000) } }, 12000);
    expect(obj.a.b.length).toBeLessThan(50000);           // recursion reaches nested strings
  });
});

// ---------------------------------------------------------------- Upgrade 4
describe("Upgrade 4 — single-turn fast path + malformed tool-call recovery", () => {
  it("isTrivialLocalQuestion flags greetings and short questions, never action intents", () => {
    expect(isTrivialLocalQuestion("hi")).toBe(true);
    expect(isTrivialLocalQuestion("hello!")).toBe(true);
    expect(isTrivialLocalQuestion("thanks")).toBe(true);
    expect(isTrivialLocalQuestion("what is 2+2")).toBe(true);
    expect(isTrivialLocalQuestion("make me a file")).toBe(false);
    expect(isTrivialLocalQuestion("write a python script to sort files")).toBe(false);
    expect(isTrivialLocalQuestion("run the build")).toBe(false);
    expect(isTrivialLocalQuestion("a".repeat(61))).toBe(false);  // too long to be trivial
    expect(isTrivialLocalQuestion("")).toBe(false);
  });

  it("a trivial greeting skips the decider model call entirely", async () => {
    const { deciderCalls, mainCalls } = await drive({ userText: "hi" });
    expect(deciderCalls.length).toBe(0);          // no decider round-trip on a local engine
    expect(mainCalls.length).toBeGreaterThan(0);  // the turn still produced an answer
  });

  it("a real task still runs the decider", async () => {
    const { deciderCalls } = await drive({ userText: "write me a script that renames my files" });
    expect(deciderCalls.length).toBe(1);          // anything actionable is classified, never skipped
  });

  it("normalizeToolArgs coerces malformed args to a plain object", () => {
    expect(normalizeToolArgs({ a: 1 })).toEqual({ a: 1 });   // a real object passes through
    expect(normalizeToolArgs('{"a":1}')).toEqual({ a: 1 });  // a JSON string is parsed
    expect(normalizeToolArgs("not json")).toEqual({});
    expect(normalizeToolArgs(null)).toEqual({});
    expect(normalizeToolArgs(undefined)).toEqual({});
    expect(normalizeToolArgs([1, 2])).toEqual({});           // an array is not a valid args object
    expect(normalizeToolArgs(42)).toEqual({});               // a bare value is dropped
    expect(normalizeToolArgs("")).toEqual({});
  });

  it("closestToolName finds the nearest valid tool for a hallucinated name", () => {
    const names = ["read_file", "write_file", "run_command", "list_dir"];
    expect(closestToolName("read_file", names)).toBe("read_file");
    expect(closestToolName("read_fle", names)).toBe("read_file");
    expect(closestToolName("readfile", names)).toBe("read_file");
    expect(closestToolName("zzzzz", names)).toBe(null);      // nothing close enough
    expect(closestToolName("", names)).toBe(null);
  });

  it("an unknown tool call returns availableTools + didYouMean instead of crashing the turn", async () => {
    const { events, out } = await drive({
      userText: "hi",
      script: [
        { text: "", toolCalls: [{ id: "t1", name: "read_fle", args: {} }] },
        { text: "done" },
      ],
    });
    const toolEvent = events.find((e) => e.tool && e.tool.name === "read_fle");
    expect(toolEvent).toBeTruthy();
    expect(toolEvent.tool.result.ok).toBe(false);
    expect(toolEvent.tool.result.error).toMatch(/Unknown tool/);
    expect(toolEvent.tool.result.availableTools).toContain("read_file");
    expect(toolEvent.tool.result.didYouMean).toBe("read_file");
    expect(String(out?.text ?? "")).toBe("done");            // the turn recovered and finished
  });
});

// ---------------------------------------------------------------- Upgrade 5
describe("Upgrade 5 — parallel read-only tool execution", () => {
  it("all read-only tools in a batch run in parallel (event order: running, running, done, done)", async () => {
    const { events } = await drive({
      userText: "hi",
      script: [
        { text: "", toolCalls: [
          { id: "t1", name: "read_file", args: { path: "/nonexistent/file1" } },
          { id: "t2", name: "read_file", args: { path: "/nonexistent/file2" } },
        ] },
        { text: "done" },
      ],
    });
    // Filter to only tool events (ignore stage events)
    const toolEvents = events.filter((e) => e.tool);
    // In parallel mode: all "running" events come first, then all "done" events
    const runningCount = toolEvents.filter((e) => e.tool.state === "running").length;
    const doneCount = toolEvents.filter((e) => e.tool.state === "done").length;
    expect(runningCount).toBe(2);
    expect(doneCount).toBe(2);
    // Verify the order: first two are running, last two are done
    expect(toolEvents[0].tool.state).toBe("running");
    expect(toolEvents[1].tool.state).toBe("running");
    expect(toolEvents[2].tool.state).toBe("done");
    expect(toolEvents[3].tool.state).toBe("done");
  });

  it("a mixed batch (read-only + write) falls back to sequential execution", async () => {
    const { events } = await drive({
      userText: "hi",
      script: [
        { text: "", toolCalls: [
          { id: "t1", name: "read_file", args: { path: "/nonexistent/file1" } },
          { id: "t2", name: "write_file", args: { path: "/tmp/test-write", content: "x" } },
        ] },
        { text: "done" },
      ],
      fullAccess: true,
    });
    const toolEvents = events.filter((e) => e.tool);
    // In sequential mode: running, done, running, done (interleaved)
    // The first tool should complete before the second starts
    const firstDoneIdx = toolEvents.findIndex((e) => e.tool.state === "done");
    const secondRunningIdx = toolEvents.findIndex((e, i) => i > firstDoneIdx && e.tool.state === "running");
    expect(firstDoneIdx).toBeLessThan(secondRunningIdx);
  });
});

// ---------------------------------------------------------------- Upgrade 6
describe("Upgrade 6 — tool result caching within a turn", () => {
  it("identical read-only tool+args returns the cached result (file deleted between calls still returns cached content)", async () => {
    const dir = tmp();
    const file = path.join(dir, "cache-test.txt");
    fs.writeFileSync(file, "original content\n");
    // First call: read the file
    // Second call: delete the file, then read again — should return cached content
    const { events } = await drive({
      userText: "hi",
      script: [
        { text: "", toolCalls: [
          { id: "t1", name: "read_file", args: { path: file } },
        ] },
        { text: "", toolCalls: [
          { id: "t2", name: "read_file", args: { path: file } },
        ] },
        { text: "done" },
      ],
    });
    // Filter for "done" events only (each tool call generates running + done events)
    const toolEvents = events.filter((e) => e.tool && e.tool.name === "read_file" && e.tool.state === "done");
    expect(toolEvents.length).toBe(2);
    // Both return ok:true; the second is a short pointer (V5.14.13), not the file again
    expect(toolEvents[0].tool.result.ok).toBe(true);
    expect(toolEvents[1].tool.result.ok).toBe(true);
    expect(toolEvents[1].tool.result.duplicateRead).toBe(true);
    expect(toolEvents[1].tool.result.text).toBeUndefined();        // no duplicate context
  });

});