// ket-unified PHASE 2 + FIX 1/FIX 2 regression shapes: (1) the cloud 502 defect - a local-only
// sampling key such as top_k reaching a cloud endpoint or the OmniRoute proxy on port 20128;
// (2) the enforced Qwen 4 anti-loop dials on the local PolyStrata port 8080; (3) the bounded
// transient-retry surface of completeWithFallback.
// Calls the REAL exported requestBody()/completeWithFallback() against a stub HTTP server -
// no real network, no API keys, no provider credentials involved.

import { describe, expect, it, beforeEach, beforeAll, afterAll } from "vitest";
import http from "node:http";
import path from "node:path";
const { createRequire } = await import("node:module");

const require = createRequire(import.meta.url);
const appRoot = path.join(__dirname, "..");
const req = (m) => require(path.join(appRoot, "electron", m));
const { requestBody, completeWithFallback, stripRawToolCallTags } = req("providers.cjs");

// ---- stub HTTP server (records every wire hit; serves the configured status) ----
let hits = 0;
let status = 200;
const server = http.createServer((reqH, res) => {
  hits += 1;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(status >= 400 ? { error: { message: `stub ${status}` } } : { id: "stub", choices: [{ message: { content: "stub" } }] }));
});

beforeAll(async () => { await new Promise((r) => server.listen(0, "127.0.0.1", r)); });
beforeEach(() => { hits = 0; status = 200; });
afterAll(() => new Promise((r) => server.close(r)));

const stubUrl = () => `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
const stubCfg = () => ({ url: stubUrl(), protocol: "openai", model: "stub-model", messages: [{ role: "user", text: "hi" }] });

describe("ket-unified FIX 1/FIX 2: OmniRoute strip + Qwen 4 anti-loop dials + bounded retry", () => {
  it("a cloud request strips the local-only sampling keys and does not mutate the caller cfg", () => {
    const cfg = {
      url: "https://api.openai.com/v1/chat/completions", // non-local -> the strip applies
      protocol: "openai",
      model: "cloud-model",
      messages: [{ role: "user", text: "hi" }],
      sampling: {
        temperature: 0.5, top_p: 0.9, top_k: 20, presence_penalty: 1.5,
        reasoning_effort: "low", reasoning_budget_tokens: 512,
        chat_template_kwargs: { enable_thinking: false },
      },
    };
    const body = requestBody(cfg);
    expect(body.temperature).toBe(0.5);
    expect(body.top_p).toBe(0.9);
    expect(body.presence_penalty).toBe(1.5);
    expect(body.reasoning_effort).toBeUndefined(); // unknown upstream capability: do not send an unverified effort value
    expect(body.top_k).toBeUndefined();            // the 502 shape: the llama.cpp param must NOT reach a cloud endpoint
    expect(body.reasoning_budget_tokens).toBeUndefined();
    expect(body.chat_template_kwargs).toBeUndefined();
    expect(cfg.sampling.top_k).toBe(20); // the strip happens on a COPY - the caller cfg object is never mutated
  });

  it("FIX 1: OmniRoute (port 20128) strips top_k and the other llama.cpp-only keys before the request", () => {
    const cfg = {
      url: "http://127.0.0.1:20128/v1/chat/completions", // local host but a cloud PROXY - it 400s on top_k
      protocol: "openai",
      model: "omniroute-model",
      messages: [{ role: "user", text: "hi" }],
      sampling: {
        temperature: 0.7, top_p: 0.8, top_k: 20, presence_penalty: 1.5,
        repetition_penalty: 0.5, reasoning_budget_tokens: 512,
        chat_template_kwargs: { enable_thinking: false },
      },
    };
    const body = requestBody(cfg);
    expect(body.top_k).toBeUndefined();                 // the 400 shape: top_k must NOT reach OmniRoute
    expect(body.repetition_penalty).toBeUndefined();
    expect(body.reasoning_budget_tokens).toBeUndefined();
    expect(body.chat_template_kwargs).toBeUndefined();
    expect(body.temperature).toBe(0.7);                 // caller dials that are NOT local-only stay on the wire
    expect(body.presence_penalty).toBe(1.5);
    expect(cfg.sampling.top_k).toBe(20);                // copy semantics: the caller cfg is never mutated
  });

  it("a local (non-PolyStrata) inference endpoint keeps top_p and reasoning_effort but strips llama.cpp-only keys (FIX 1)", () => {
    const body = requestBody({
      url: "http://127.0.0.1:1234/v1/chat/completions", // local, not :8080, model not qwen4/polystrata
      protocol: "openai",
      model: "local-model",
      messages: [{ role: "user", text: "hi" }],
      sampling: { top_k: 20, chat_template_kwargs: { enable_thinking: false }, reasoning_effort: "off" },
    });
    expect(body.top_p).toBe(0.8); // LOCAL_SAMPLING_DEFAULTS still fills untouched fields
    expect(body.top_k).toBeUndefined();
    expect(body.chat_template_kwargs).toBeUndefined();
    expect(body.reasoning_effort).toBe("none"); // provider-compatible API field for non-thinking mode
  });

  it("FIX 2: PolyStrata port 8080 NON-THINKING keeps top_k 20 and enforces presence_penalty 1.5", () => {
    const body = requestBody({
      url: "http://127.0.0.1:8080/v1/chat/completions",
      protocol: "openai",
      model: "qwen4-14b",
      messages: [{ role: "user", text: "hi" }],
      sampling: { chat_template_kwargs: { enable_thinking: false } },
    });
    expect(body.top_k).toBe(20);
    expect(body.presence_penalty).toBe(1.5);
    expect(body.temperature).toBe(0.7);
    expect(body.top_p).toBe(0.8);
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it("FIX 2: PolyStrata port 8080 THINKING keeps top_k 20 and enforces presence_penalty 0", () => {
    const body = requestBody({
      url: "http://127.0.0.1:8080/v1/chat/completions",
      protocol: "openai",
      model: "qwen4-14b",
      messages: [{ role: "user", text: "hi" }],
      sampling: { chat_template_kwargs: { enable_thinking: true } },
    });
    expect(body.top_k).toBe(20);
    expect(body.presence_penalty).toBe(0);
    expect(body.temperature).toBe(1.0);
    expect(body.top_p).toBe(0.95);
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: true });
  });

  it("FIX 1: a qwen4/polystrata-named model on a non-8080 URL is still a PolyStrata target", () => {
    const body = requestBody({
      url: "http://127.0.0.1:9999/v1/chat/completions", // local, wrong port - the MODEL name decides
      protocol: "openai",
      model: "polystrata-qwen4",
      messages: [{ role: "user", text: "hi" }],
      sampling: { chat_template_kwargs: { enable_thinking: false } },
    });
    expect(body.top_k).toBe(20); // model name makes it a PolyStrata target -> keys kept
    expect(body.presence_penalty).toBe(1.5);
  });

  it("FIX 2 (Ask mode): stray tool markup is stripped from the resolved reply text", () => {
    const L = String.fromCharCode(60), R = String.fromCharCode(62);
    const raw = "Sure! Here is the plan.\n" + L + "tool" + R + '{"name":"web_consult","args":{}}' + L + "/" + "tool" + R + "\nBack to prose.";
    const clean = stripRawToolCallTags(raw);
    expect(clean).not.toContain("tool_call");
    expect(clean).toContain("Sure!");
    expect(clean).toContain("Back to prose.");
  });

  it("completeWithFallback exhausts transient 502 retries and then throws - bounded, no hang", async () => {
    status = 502;
    const events = [];
    let err = null;
    try {
      await completeWithFallback(stubCfg(), (e) => events.push(e), { timeoutMs: 5000 });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error); // exhaustion surfaces to the caller (agent.cjs model walk), not a hang
    expect(hits).toBeGreaterThanOrEqual(3); // initial attempt + 2 same-model retries before the throw
  });

  it("a 401 that surfaces as 'Connection failed: 401 Unauthorized' is transient-classified: bounded retries then a throw - not a silent empty result", async () => {
    status = 401;
    const events = [];
    let err = null;
    try {
      await completeWithFallback(stubCfg(), (e) => events.push(e), { timeoutMs: 5000 });
    } catch (e) { err = e; }
    // Production path: postJson's httpError(401) is re-wrapped by completeStream's mapAbort
    // into "Connection failed: 401 Unauthorized - check the API key" (the status property is
    // dropped), so completeWithFallback's message-prefix transient check classifies it as
    // TRANSIENT: 1 initial attempt + maxRetries(2) same-model retries with 400 ms backoff,
    // then the error THROWS to the caller's model walk (agent.cjs). It never reaches the
    // non-transient swallow-to-empty-result path (that path is for errors whose message does
    // NOT start with "Connection failed" and whose status is not in the TRANSIENT set).
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toContain("401 Unauthorized"); // the auth failure surfaces loudly, not as an empty turn
    expect(hits).toBe(3); // exactly bounded: 1 initial + 2 retries, then the throw - no hang, no 401 retry storm
    expect(events.some((e) => e.error)).toBe(false); // the throw path emits no error event (only the swallow path does)
  });
});