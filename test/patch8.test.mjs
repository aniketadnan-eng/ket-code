// KetCode V5.14.21 PATCH 8 tests. Gemini only: if NO new answer element and NO stop button
// is ever seen, ask() fails loud after the no-answer threshold instead of waiting for the
// full timeout. Real WebConsult.ask() with a fake window. The answer poll is driven by a
// per-test pollScript(pollNumber, before). The first poll runs ~1000 ms after the send.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-p8-"));
const req = (m) => require(path.join(appRoot, "electron", m));

const REASON = "Web AI failed: Gemini did not start answering, try again";
const GEM_PAGE = {
  url: "https://gemini.google.com/app",
  editors: ["rich-textarea .ql-editor"],
  sendButtons: ['button[aria-label="Send"]'],
  answerSel: "model-response .markdown",
};

function fakeClipboard(clipAnswer) {
  let current = "user's clipboard text";
  const c = {
    writes: [],
    readText() { return current; },
    writeText(t) { c.writes.push(String(t)); current = String(t); },
    markCopied() { current = clipAnswer; },
    readImage() { return { toDataURL: () => "data:image/png,fake" }; },
    writeImage() {},
  };
  return c;
}

// Copy of the copyread.test.mjs fake window, with ONE change: the answer poll is
// scripted by s.pollScript(pollNumber, before) -> { n, text, stop }.
function fakeGeminiWindow(scenario, clip) {
  const s = { respCount: 0, polls: 0, copyBtn: true, ...scenario };
  const q = (src, re) => { const m = String(src).match(re); return m ? JSON.parse(m[1]) : null; };
  const wc = {
    async executeJavaScript(src) {
      const S = String(src);
      if (S.includes("KET-COPYREAD-FIND")) {
        const baseline = q(S, /const baseline = (\d+);/) ?? 0;
        if (s.copyBtn && s.respCount > baseline) return JSON.stringify({ found: true, count: s.respCount, rect: [20, 30] });
        return JSON.stringify({ found: s.copyBtn, count: s.respCount });
      }
      if (S.includes("KET-COPYREAD-CLICK")) {
        if (!s.copyBtn) return JSON.stringify({ ok: false });
        clip.markCopied();
        return JSON.stringify({ ok: true });
      }
      if (S.includes("captchaVisible")) { // the answer poll
        const before = q(S, /const before = (\d+);/) ?? 0;
        s.polls += 1;
        const p = s.pollScript(s.polls, before);
        return JSON.stringify({ n: p.n ?? 0, text: p.text ?? "", body: "", captcha: false, stop: p.stop === true, selCounts: {} });
      }
      if (S.includes("lastText: (all[all.length - 1]")) return JSON.stringify({ n: s.respCount, lastText: "" }); // baseline count
      if (S.includes('return "wait"')) return JSON.stringify("ok");
      if (S.includes("el.focus(); el.click();")) return JSON.stringify("ok");
      if (S.includes("len: t.trim()")) return JSON.stringify({ len: String(s.editorText ?? "").trim().length });
      if (S.includes("edLen")) return JSON.stringify({ edLen: String(s.editorText ?? "").trim().length, url: s.url });
      if (S.includes('return "clicked"')) { s.respCount += 1; s.editorText = ""; s.url = s.url + "/c/fresh"; return JSON.stringify("clicked"); }
      if (S.includes('document.body ? document.body.innerText : ""')) return JSON.stringify("");
      return JSON.stringify(null);
    },
    insertText(t) { s.editorText = String(t); },
    sendInputEvent() {},
    focus() {},
    blur() {},
    isFocused: () => false,
    getURL: () => s.url,
    url: () => s.url,
    session: {
      setPermissionRequestHandler() {},
      setPermissionCheckHandler() {},
      getPermissionRequestHandler() { return null; },
      getPermissionCheckHandler() { return null; },
    },
    debugger: { attach() {}, detach() {}, async sendCommand() { return {}; } },
  };
  return { webContents: wc, isDestroyed: () => false, isFocused: () => false, focus() {}, blur() {}, async loadURL(u) { s.url = u; }, _s: s };
}

async function run({ pollScript, respCount = 0, timeoutMs, threshold = 3500 }) {
  const clip = fakeClipboard("COPIED ANSWER");
  const { WebConsult } = req("webconsult.cjs");
  const win = fakeGeminiWindow({ ...GEM_PAGE, respCount, pollScript }, clip);
  const c = new WebConsult(tmp(), { clipboard: clip, makeWindow: () => win });
  c.minGapMs = 0;
  c.copyBtnWaitMs = 1500;
  c.geminiNoAnswerMs = threshold;
  const logs = [];
  c.ketLog = (msg) => logs.push(String(msg));
  const r = await c.ask("what is 90+90", { serviceId: "gemini", timeoutMs, editorWaitMs: 800 });
  return { r, logs, win };
}
const failLogs = (logs) => logs.filter((l) => l.includes("GEMINI-FAIL"));

describe("PATCH 8: Gemini fails loud when it never starts answering", () => {
  it("A. no element and no stop for the whole threshold -> ok:false, exact reason, GEMINI-FAIL logged", async () => {
    const { r, logs } = await run({ timeoutMs: 12000, pollScript: () => ({ n: 0, text: "", stop: false }) });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe(REASON);
    const f = failLogs(logs);
    expect(f.length).toBe(1);
    expect(f[0]).toContain("sawActivity=false");
    expect(f[0]).toContain("threshold=3500");
  }, 60000);

  it("B. a new element shows up before the threshold -> no early fail, the answer is returned", async () => {
    const { r, logs } = await run({
      timeoutMs: 30000,
      pollScript: (k) => (k < 2 ? { n: 0 } : { n: 1, text: "Gemini answer text" }),
    });
    expect(failLogs(logs).length).toBe(0);
    expect(r.ok).toBe(true);
    expect(r.answer).toBe("COPIED ANSWER");
  }, 60000);

  it("C. a visible stop button with no element until AFTER the threshold -> no early fail", async () => {
    // polls 1-4: stop visible, no element (poll 4 is past 3500 ms). poll 5: stop gone, still no element,
    // elapsed > threshold: must NOT fail because stop was seen. poll 6+: the answer.
    const { r, logs } = await run({
      timeoutMs: 40000,
      pollScript: (k) => (k <= 4 ? { n: 0, stop: true } : k === 5 ? { n: 0, stop: false } : { n: 1, text: "Gemini answer text" }),
    });
    expect(failLogs(logs).length).toBe(0);
    expect(r.ok).toBe(true);
  }, 60000);

  it("D. an element appears once then disappears -> still no early fail (ends at the normal timeout)", async () => {
    const { r, logs } = await run({
      timeoutMs: 9000,
      pollScript: (k) => (k === 1 ? { n: 1, text: "transient" } : { n: 0, text: "", stop: false }),
    });
    expect(failLogs(logs).length).toBe(0);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("did not answer within");
  }, 60000);

  it("E. an OLD answer already on the page does not count as activity -> still fails loud", async () => {
    // respCount starts at 1 so before=1. The poll keeps showing n=1 (the old answer) and no new text.
    const { r, logs } = await run({ respCount: 1, timeoutMs: 12000, pollScript: () => ({ n: 1, text: "", stop: false }) });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe(REASON);
    const f = failLogs(logs);
    expect(f.length).toBe(1);
    expect(f[0]).toContain("before=1");
    expect(f[0]).toContain("n=1");
  }, 60000);
});