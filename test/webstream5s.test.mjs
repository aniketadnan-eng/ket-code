// Hermes upgrade test: ChatGPT free-web streaming within 5 seconds + the 5s watchdog. Drives the
// REAL WebConsult.ask() through the project's fake-window harness (copied verbatim from
// test/stream34.test.mjs - test infrastructure, not a re-implementation of anything under test).
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-ws5-"));
const req = (m) => require(path.join(appRoot, "electron", m));
const { WebConsult } = req("webconsult.cjs");

// ---- a faithful fake of the consult window (verbatim from test/stream34.test.mjs) ----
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
        const q = qFrom(S, /set\? set\.call\(el, ((?:"(?:[^"\\]|\\.)*"))\)\) : \(el\.value = ((?:"(?:[^"\\]|\\.)*"))\);/) ?? qFrom(S, /el\.value = ((?:"(?:[^"\\]|\\.)*"));?/);
        if (q != null) s.editorText = q;
        return JSON.stringify("ok");
      }
      if (S.includes('return "clicked"')) {
        if ((s.sendButtons ?? []).length && !s.captcha) { doSend(); return JSON.stringify("clicked"); }
        return JSON.stringify("no-button");
      }
      if (S.includes("document.body ? document.body.innerText")) return JSON.stringify(s.body ?? "");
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
  sendButtons: ['[data-testid="send-button"]'],
  answerSel: '[data-markdown-text-style="assistant-message"]',
  responseEls: { '[data-markdown-text-style="assistant-message"]': { count: 0, lastText: "" } },
  body: "ChatGPT\nMessage ChatGPT",
  answer: "A heap keeps the biggest toy on top.",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("Hermes: ChatGPT free-web 5s streaming", () => {
  it("the first chunk arrives in the UI well under 5s when the page answers promptly", async () => {
    const dir = tmp();
    const c = makeConsult({ ...CHATGPT, responseEls: { '[data-markdown-text-style="assistant-message"]': { count: 0, lastText: "" } } }, dir);
    const chunks = [];
    const t0 = Date.now();
    let firstMs = null;
    const p = c.ask("what is a heap?", { serviceId: "chatgpt", timeoutMs: 30000, editorWaitMs: 2000, onChunk: (ch) => { if (firstMs === null) firstMs = Date.now() - t0; chunks.push(ch); } });
    for (let i = 0; i < 50 && chunks.length === 0; i += 1) await sleep(200);
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(firstMs).toBeLessThan(5000); // the <= 5s requirement: first text within 5s of the ask
    const r = await p;
    expect(r.ok).toBe(true);
    const log = fs.readFileSync(path.join(dir, "ket-send.log"), "utf8");
    expect(log).toContain("STREAM first chunk at=");
  }, 60000);

  it("a page that never answers fires the 5s watchdog and stays silent until the deadline", async () => {
    const dir = tmp();
    const scenario = { ...CHATGPT, answer: "", responseEls: { '[data-markdown-text-style="assistant-message"]': { count: 0, lastText: "" } } }; // send happens, but the assistant element stays empty
    const c = makeConsult(scenario, dir);
    const chunks = [];
    const p = c.ask("what is a heap?", { serviceId: "chatgpt", timeoutMs: 6000, editorWaitMs: 2000, onChunk: (ch) => chunks.push(ch) });
    await p;
    expect(chunks).toEqual([]); // nothing streamed while the page is silent
    const log = fs.readFileSync(path.join(dir, "ket-send.log"), "utf8");
    expect(log).toContain("STREAM-WATCHDOG no first chunk yet");
  }, 30000);
});
