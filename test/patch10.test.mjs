// KetCode V5.14.21 PATCH 10 - after a REAL web_consult failure (ok:false and NOT a
// needsLogin/captcha shape) the main agent loop must NOT run web_consult again in the
// same turn: the earlier failure reason is handed back unchanged. A needs-login or
// captcha failure does NOT block a later call (a retry after web_login is legitimate).
// These drive the REAL runTurn() tool loop with a scripted model and a fake ctx.webPool,
// and assert on how many times the pool was called - never on elapsed time.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-p10-"));
const providers = require(path.join(appRoot, "electron", "providers.cjs"));
const { runTurn } = reqAgent();

function reqAgent() { return require(path.join(appRoot, "electron", "agent.cjs")); }

const REAL_FAIL = "Web AI failed: no visible Copy button appeared on the new answer (mr=2, copyCandidates=0/0 visible, aria=[]), try again";

// Drives one turn. `poolResults` are returned by the fake pool in order (last one repeats).
// `modelRounds[i]` is what the scripted model answers on round i; the default script calls
// web_consult on rounds 0 and 1, then gives a final text.
async function drive({ poolResults, modelRounds, userText = "what is 18+15" }) {
  const poolCalls = [];
  const pool = {
    async askText(prompt, opts) {
      poolCalls.push({ prompt, opts });
      const r = poolResults[Math.min(poolCalls.length - 1, poolResults.length - 1)];
      return typeof r === "function" ? r() : r;
    },
  };
  const settings = { get: () => ({ pipeline: {}, webconsult: { enabled: true } }) };
  const entries = [{ id: "m1", name: "fake", url: "http://x", protocol: "openai", apiKey: "k", model: "fake" }];
  const ctx = { dataDir: tmp(), projectDir: null, settings, webPool: pool, webAttachments: [] };

  const origDec = providers.complete, origMain = providers.completeWithFallback;
  const seenMsgs = [];
  let round = 0;
  providers.complete = async () => ({ text: '{"type":"question","needs":[],"size":"small"}' }); // decider
  providers.completeWithFallback = async (cfg) => {
    seenMsgs.push(cfg.messages);
    const r = modelRounds[Math.min(round, modelRounds.length - 1)];
    round += 1;
    return r;
  };
  let out;
  try {
    out = await runTurn({ history: [], userText, mode: "auto", entries, primaryId: "m1", settings, ctx, routeMode: "auto" });
  } finally {
    providers.complete = origDec;
    providers.completeWithFallback = origMain;
  }
  return { poolCalls, out, seenMsgs, modelRounds: round };
}

const wc = (id, question, service) => ({ text: "", toolCalls: [{ id, name: "web_consult", args: { question, ...(service ? { service } : {}) } }] });
const done = (text) => ({ text });
const toolTexts = (msgs) => msgs.filter((m) => m.role === "tool").map((m) => m.text);
const parsed = (msgs) => toolTexts(msgs).map((t) => JSON.parse(t));

describe("PATCH 10: a failed web_consult blocks further web_consult calls in the turn", () => {
  it("(1) real failure, model calls again -> pool called ONCE, model gets the blocked result with the ORIGINAL reason", async () => {
    const fail = { ok: false, reason: REAL_FAIL, service: "Gemini (web)" };
    const { poolCalls, seenMsgs } = await drive({
      poolResults: [fail, { ok: true, service: "ChatGPT", answer: "never reached" }],
      modelRounds: [wc("c1", "what is 18+15", "gemini"), wc("c2", "what is 18+15", "gemini"), done("it failed")],
    });
    expect(poolCalls.length).toBe(1); // the second call never reached the pool
    const tools = parsed(seenMsgs[2]); // what the model saw on the final round
    expect(tools.length).toBe(2);
    expect(tools[0]).toMatchObject({ ok: false, reason: REAL_FAIL }); // the real failure
    expect(tools[1]).toMatchObject({ ok: false, reason: REAL_FAIL }); // unchanged reason
    expect(tools[1].note).toBe("web_consult already failed once this turn. Do NOT call any web AI again this turn. Tell the user the exact failure reason.");
  }, 30000);

  it("(2) needs-login failure, model calls again -> the second call IS allowed (pool called twice)", async () => {
    const login = { ok: false, needsLogin: true, reason: "Gemini (web) needs a sign-in - open it once.", service: "Gemini (web)" };
    const { poolCalls, seenMsgs } = await drive({
      poolResults: [login, { ok: true, service: "Gemini (web)", answer: "33" }],
      modelRounds: [wc("c1", "what is 18+15", "gemini"), wc("c2", "what is 18+15", "gemini"), done("33")],
    });
    expect(poolCalls.length).toBe(2); // retry after a login wall is legitimate
    const tools = parsed(seenMsgs[2]);
    expect(tools[0]).toMatchObject({ ok: false, needsLogin: true }); // the tool's login shape
    expect(tools[1]).toMatchObject({ ok: true, answer: "33" }); // the retry really ran
  }, 30000);

  it("(2b) captcha failure, model calls again -> the second call IS allowed (pool called twice)", async () => {
    const cap = { ok: false, captcha: true, reason: "Gemini (web) is asking a CAPTCHA (slider/puzzle).", service: "Gemini (web)" };
    const { poolCalls } = await drive({
      poolResults: [cap, { ok: true, service: "Gemini (web)", answer: "33" }],
      modelRounds: [wc("c1", "what is 18+15", "gemini"), wc("c2", "what is 18+15", "gemini"), done("33")],
    });
    expect(poolCalls.length).toBe(2);
  }, 30000);

  it("(3) first call ok:true, model calls again -> still blocked as today (the same answer, no 2nd pool call)", async () => {
    const ok = { ok: true, service: "Gemini (web)", answer: "33" };
    const { poolCalls, seenMsgs } = await drive({
      poolResults: [ok, ok],
      modelRounds: [wc("c1", "what is 18+15", "gemini"), wc("c2", "what is 18+15", "gemini"), done("33")],
    });
    expect(poolCalls.length).toBe(1);
    const tools = parsed(seenMsgs[2]);
    expect(tools[1]).toMatchObject({ ok: true, answer: "33", duplicateSkipped: true }); // existing behavior
    expect(tools[1].note).toBe("web_consult was already answered in this turn; this is that same answer. Do not call it again.");
  }, 30000);

  it("(4) a DIFFERENT service on the second call after a real failure (gemini fails, model asks chatgpt) -> blocked, pool called once", async () => {
    const fail = { ok: false, reason: REAL_FAIL, service: "Gemini (web)" };
    const { poolCalls, seenMsgs } = await drive({
      poolResults: [fail, { ok: true, service: "ChatGPT", answer: "never reached" }],
      modelRounds: [wc("c1", "what is 18+15", "gemini"), wc("c2", "what is 18+15", "chatgpt"), done("it failed")],
    });
    expect(poolCalls.length).toBe(1);
    expect(poolCalls[0].opts.prefer).toBe("gemini");
    const tools = parsed(seenMsgs[2]);
    expect(tools[1]).toMatchObject({ ok: false, reason: REAL_FAIL });
  }, 30000);

  it("(5) an error-only failure shape (ok:false with `error`, no reason) is blocked too and its error text is kept", async () => {
    // the pool answers a disabled service with { ok:false, error } (no `reason` field)
    const fail = { ok: false, error: "Web consult is disabled in Settings.", service: "zai" };
    const { poolCalls, seenMsgs } = await drive({
      poolResults: [fail, { ok: true, service: "zai", answer: "never reached" }],
      modelRounds: [wc("c1", "what is 18+15", "zai"), wc("c2", "what is 18+15", "zai"), done("it failed")],
    });
    expect(poolCalls.length).toBe(1);
    const tools = parsed(seenMsgs[2]);
    expect(tools[1]).toMatchObject({ ok: false, reason: "Web consult is disabled in Settings." });
  }, 30000);
});
