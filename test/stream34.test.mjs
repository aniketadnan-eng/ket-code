// KetCode PATCH 34 - Job A streaming tests (replace semantics, ChatGPT only).
// Tests the REAL exported functions (streamShouldEmit, streamOnChunk, WEB_STREAM,
// cleanAnswer) and drives the REAL ask() through the project's fake-window harness
// (copied verbatim from test/webconsult.test.mjs - test infrastructure, not a
// re-implementation of anything under test).
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-wc-"));
const req = (m) => require(path.join(appRoot, "electron", m));
const { cleanAnswer, streamShouldEmit, WebConsult } = req("webconsult.cjs");
const { WEB_STREAM, streamOnChunk } = req("tools.cjs");
const agent = req("agent.cjs");
const providers = req("providers.cjs");

// ---- a faithful fake of the consult window (verbatim from test/webconsult.test.mjs) ----
function fakeWindow(scenario) {
  const s = {
    url: scenario.url,
    editorText: "",
    inserted: [],
    shown: 0,
    loads: [],
    probePolls: 0,
    sendClicks: 0,
    solved: false,
    ...scenario,
  };
  const qFrom = (src, re) => {
    const m = String(src).match(re);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
  };
  const t0 = Date.now();
  const editorsPresent = () => (s.editors ?? []).length > 0 && Date.now() - t0 >= (s.editorsAfterMs ?? 0);
  const respondToSelectors = (src) => qFrom(src, /const sels = (\[[^\n]*?\]);/) ?? [];
  const doSend = () => {
    s.sendClicks += 1;
    if (s.captchaAfterSend && !s.captchaHandled) { s.captcha = true; s.captchaHandled = true; return; }
    s.editorText = "";
    s.url = s.urlAfterSend ?? (s.url.replace(/\/$/, "") + "/c/fresh");
    const sel = s.answerSel;
    s.responseEls[sel] ??= { count: 0, lastText: "" };
    s.responseEls[sel].count += 1;
    s.responseEls[sel].lastText = typeof s.answer === "function" ? s.answer(s.sendClicks) : s.answer;
  };
  const wc = {
    async executeJavaScript(src) {
      const S = String(src);
      if (S.includes("captchaVisible")) {
        const sels = respondToSelectors(S);
        const before = qFrom(S, /const before = (\d+);/) ?? 0;
        const baseLast = qFrom(S, /const baseLast = ("(?:[^"\\]|\\.)*");/) ?? "";
        let hit = { n: 0, text: "" };
        for (const sel of sels) {
          const el = s.responseEls[sel];
          if (!el || !el.count) continue;
          const txt = String(el.lastText ?? "");
          if (el.count > before || (el.count === before && txt && txt.slice(0, 400) !== baseLast)) {
            hit = { n: el.count, text: txt }; break;
          }
          if (!hit.n) hit = { n: el.count, text: "" };
        }
        return JSON.stringify({ ...hit, body: s.body ?? "", captcha: s.captcha === true });
      }
      if (S.includes("verify you are human")) {
        if (s.captcha === true) return JSON.stringify({ hit: "[class*='captcha']" });
        if ((s.body ?? "").toLowerCase().includes("captcha")) return JSON.stringify({ hit: "captcha" });
        return JSON.stringify(null);
      }
      if (S.includes("elSels")) {
        s.probePolls += 1;
        if (s.solveAfter && s.probePolls >= s.solveAfter) { s.captcha = false; }
        return JSON.stringify(s.captcha === true ? { hit: "[class*='captcha']" } : null);
      }
      if (S.includes("log in to continue")) {
        if (s.loginVisible) return JSON.stringify("selector-hit");
        const texts = qFrom(S, /const texts = (\[[^\n]*?\]);/) ?? null;
        const head = (s.body ?? "").slice(0, 900);
        if (texts && texts.length && texts.every((x) => head.includes(x))) return JSON.stringify("text-match");
        return JSON.stringify(null);
      }
      if (S.includes("loginTexts")) {
        s.probePolls += 1;
        if (s.solveAfter && s.probePolls >= s.solveAfter) { s.loginVisible = false; s.body = s.bodyAfterLogin ?? s.body; }
        return JSON.stringify(s.loginVisible === true);
      }
      if (S.includes('return "wait"')) return JSON.stringify(editorsPresent() ? "ok" : "wait");
      if (S.includes("lastText: (all[all.length - 1]")) {
        for (const sel of respondToSelectors(S)) {
          const el = s.responseEls[sel];
          if (el && el.count) return JSON.stringify({ n: el.count, lastText: String(el.lastText ?? "").trim().slice(0, 400) });
        }
        return JSON.stringify({ n: 0, lastText: "" });
      }
      if (S.includes("edLen")) return JSON.stringify({ edLen: String(s.editorText ?? "").trim().length, url: s.url });
      if (S.includes('el.focus(); el.click();')) return JSON.stringify(editorsPresent() ? "ok" : "no-editor");
      if (S.includes("len: t.trim()")) return JSON.stringify({ len: String(s.editorText ?? "").trim().length });
      if (S.includes('document.execCommand("insertText"')) {
        const q = qFrom(S, /insertText", false, ((?:"(?:[^"\\]|\\.)*"))\)/);
        if (q != null) s.editorText = q;
        return JSON.stringify("ok");
      }
      if (S.includes("el.constructor.prototype")) {
        const q = qFrom(S, /set\? set\.call\(el, ((?:"(?:[^"\\]|\\.)*"))\) : \(el\.value = ((?:"(?:[^"\\]|\\.)*"))\);/) ?? qFrom(S, /el\.value = ((?:"(?:[^"\\]|\\.)*"));?/);
        if (q != null) s.editorText = q;
        return JSON.stringify("ok");
      }
      if (S.includes('return "clicked"')) {
        if ((s.sendButtons ?? []).length && !s.captcha) { doSend(); return JSON.stringify("clicked"); }
        return JSON.stringify("no-button");
      }
      if (S.includes('await (async () => document.body ? document.body.innerText : "")()')) return JSON.stringify(s.body ?? "");
      return JSON.stringify(null);
    },
    insertText(text) { s.inserted.push(String(text).length); if (s.insertTextWorks !== false) s.editorText = String(text); },
    sendInputEvent(ev) { s.lastKey = ev; },
    focus() {},
    getURL: () => s.url,
    url: () => s.url,
  };
  const win = {
    webContents: wc,
    async loadURL(u) { s.loads.push(u); s.url = u; },
    setBounds() {},
    show() { s.shown += 1; },
    hide() { s.hidden = (s.hidden ?? 0) + 1; },
    focus() {},
    isDestroyed: () => false,
    _s: s,
  };
  return win;
}

function makeConsult(scenario, dataDir = tmp()) {
  const c = new WebConsult(dataDir, { makeWindow: () => fakeWindow(scenario) });
  c.minGapMs = 0;
  return c;
}

// A signed-in ChatGPT home page (recipe selectors from webconsult.cjs DEFAULT_RECIPES).
const CHATGPT = {
  url: "https://chatgpt.com/",
  editors: ["#prompt-textarea"],
  sendButtons: ["[data-testid=\"send-button\"]"],
  answerSel: "[data-markdown-text-style=\"assistant-message\"]",
  responseEls: { "[data-markdown-text-style=\"assistant-message\"]": { count: 0, lastText: "" } },
  body: "ChatGPT\nMessage ChatGPT",
  answer: "A heap keeps the biggest toy on top.",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("PATCH 34 Job A: streamShouldEmit + cleanAnswer (replace semantics)", () => {
  it("survives a prefix change: early text with a noise line, later text with a fence added", () => {
    const early = "Here is the answer.\nand\nNow the code:\n";
    const later = early + "```python\nx = 1\ny = 2\n```\nDone.";
    const a = cleanAnswer(early, "question text that is long enough to matter here");
    const b = cleanAnswer(later, "question text that is long enough to matter here");
    // the old starts-with rule would go silent here; the new rule must emit
    expect(b.startsWith(a)).toBe(false);
    expect(streamShouldEmit(a, b)).toBe(true);
  });

  it("emits on a changed tick even when the text got shorter or fully different", () => {
    expect(streamShouldEmit("the first partial answer text", "complete different text now")).toBe(true);
    expect(streamShouldEmit("same", "same")).toBe(false);
    expect(streamShouldEmit("", "x")).toBe(false);
    expect(streamShouldEmit("", "real answer text")).toBe(true);
  });
});

describe("PATCH 34 Job A: WEB_STREAM switch (tools.cjs)", () => {
  it("WEB_STREAM is on and streamOnChunk(false, h) is null (= today's behavior)", () => {
    expect(WEB_STREAM).toBe(true);
    const h = () => {};
    expect(streamOnChunk(false, h)).toBe(null);
    expect(streamOnChunk(false, undefined)).toBe(null);
    expect(streamOnChunk(true, h)).toBe(h);
  });
});

describe("PATCH 34 Job A: real ask() streaming (ChatGPT, fake window)", () => {
  it("emits a chunk on a changed tick with { full, service } and a final flush", async () => {
    const dir = tmp();
    const c = makeConsult({ ...CHATGPT }, dir);
    const chunks = [];
    const p = c.ask("what is a heap?", { serviceId: "chatgpt", timeoutMs: 60000, editorWaitMs: 2000, onChunk: (ch) => chunks.push(ch) });
    // wait until the first chunk (the answer text appeared on the page)
    for (let i = 0; i < 100 && chunks.length === 0; i += 1) await sleep(200);
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    // change the page text mid-stream to a DIFFERENT text (not a prefix extension)
    const sel = CHATGPT.answerSel;
    c.win._s.responseEls[sel].lastText = "Completely rewritten answer about heaps and trees.";
    const r = await p;
    expect(r.ok).toBe(true);
    expect(chunks.length).toBeGreaterThanOrEqual(2); // first tick + changed tick (+ final)
    for (const ch of chunks) {
      expect(typeof ch.full).toBe("string");
      expect(typeof ch.service).toBe("string");
      expect(ch.delta).toBeUndefined(); // replace semantics: full text, no delta key
    }
    // the final flush is the last chunk and equals the final answer
    expect(chunks[chunks.length - 1].full).toBe(r.answer);
    // the ket log carries the STREAM lines
    const log = fs.readFileSync(path.join(dir, "ket-send.log"), "utf8");
    expect(log).toContain("STREAM first chunk at=");
    expect(log).toContain("STREAM final");
  }, 90000);

  it("a non-ChatGPT service emits no chunks even with onChunk passed", async () => {
    const ZAI = {
      url: "https://chat.z.ai/",
      editors: ["textarea#chat-input"],
      sendButtons: ["button[aria-label=\"Send Message\"]"],
      answerSel: ".chat-assistant.markdown-prose",
      responseEls: { ".chat-assistant.markdown-prose": { count: 0, lastText: "" } },
      body: "Home\nG\nNew Chat\nFiles\nShare\nSend a Message\nGLM-5.3-Flash\nGenerated by AI. For reference only.",
      answer: "The zai answer is here.",
    };
    const c = makeConsult({ ...ZAI });
    const chunks = [];
    const r = await c.ask("q?", { serviceId: "zai", timeoutMs: 30000, editorWaitMs: 800, onChunk: (ch) => chunks.push(ch) });
    expect(r.ok).toBe(true);
    expect(chunks).toEqual([]);
  }, 60000);
});

describe("PATCH 34 Job A: runTurn emits a final REPLACE and no duplicate verbatim block", () => {
  it("one webStream final event, zero 'answered (exact text)' tokens", async () => {
    const events = [];
    const ANSWER = "A heap is like a pile of toys where the biggest toy is always on top.";
    // fake provider: first call returns a NATIVE web_consult tool call (toolMode auto)
    const orig = providers.completeWithFallback;
    providers.completeWithFallback = async () => ({ text: "", toolCalls: [{ id: "c1", name: "web_consult", args: { question: "what is a heap" } }] });
    try {
      const fakePool = {
        askText: async (prompt, opts) => {
          if (typeof opts?.onChunk === "function") opts.onChunk({ full: ANSWER, service: "ChatGPT (web)" });
          return { ok: true, service: "ChatGPT (web)", answer: ANSWER };
        },
      };
      const settings = { get: () => ({ pipeline: {}, webconsult: {}, routing: {} }) };
      const ctx = { settings, webPool: fakePool, webAttachments: [], dataDir: tmp() };
      const r = await agent.runTurn({
        userText: "ask chatgpt what is a heap", mode: "auto", routeMode: "auto",
        entries: [{ id: "m1", name: "Fake", url: "http://127.0.0.1:9", protocol: "openai", model: "fake", apiKey: "k" }],
        primaryId: "m1", settings, ctx,
        onEvent: (e) => events.push(e),
      });
      expect(r.ok !== false).toBe(true);
      const finals = events.filter((e) => e.webStream && e.webStream.final);
      const verbatimTokens = events.filter((e) => typeof e.token === "string" && e.token.includes("answered (exact text)"));
      expect(finals.length).toBe(1);
      expect(finals[0].webStream.full).toBe(ANSWER);
      expect(finals[0].webStream.service).toBe("ChatGPT (web)");
      expect(verbatimTokens.length).toBe(0); // no duplicate verbatim block
      // the saved session text (the renderer rule applied to the events) is header + answer ONCE
      let text = "";
      let base = null;
      const header = "\n\n**ChatGPT (web) answered (exact text):**\n\n";
      for (const e of events) {
        if (typeof e.token === "string") text += e.token;
        if (e.webStream && !e.webStream.final) { base = typeof base === "number" ? base : text.length; text = text.slice(0, base) + header + e.webStream.full; }
        if (e.webStream && e.webStream.final) { base = typeof base === "number" ? base : text.length; text = text.slice(0, base) + header + e.webStream.full + "\n\n"; base = null; }
      }
      expect(text).toBe(header + ANSWER + "\n\n");
    } finally {
      providers.completeWithFallback = orig;
    }
  }, 60000);
});
