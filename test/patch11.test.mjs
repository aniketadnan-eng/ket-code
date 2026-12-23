// KetCode V5.14.21 PATCH 11 tests - Gemini Copy-button wait at the ask() call site:
//   btnWaitMs = copyBtnWaitMs ?? max(floor, min(maxWait, timeLeftBeforePollDeadline - reserve))
// Gemini can show "Analyzing" / a code execution block for 70-155 s before the plain Copy
// button appears. Real WebConsult.ask() with the fake Gemini window; copyReadAnswer is
// stubbed to CAPTURE the opts it receives. Assertions are on captured values, never time.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-p11-"));
const req = (m) => require(path.join(appRoot, "electron", m));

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

const GEM_PAGE = {
  url: "https://gemini.google.com/app",
  editors: ["rich-textarea .ql-editor"],
  sendButtons: ['button[aria-label="Send"]'],
  answerSel: "model-response .markdown",
};

// Fake Gemini window (copyread/patch8 style). s.firstPollAt records when the answer poll
// first ran - the poll deadline starts about one second BEFORE that.
function fakeGeminiWindow(scenario, clip) {
  const s = { respCount: 0, polls: 0, copyBtn: true, clickFails: false, debuggerWorks: false, firstPollAt: 0, ...scenario };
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
        if (s.clickFails || !s.copyBtn) return JSON.stringify({ ok: false });
        clip.markCopied();
        return JSON.stringify({ ok: true });
      }
      if (S.includes("captchaVisible")) { // the answer poll
        const before = q(S, /const before = (\d+);/) ?? 0;
        s.polls += 1;
        if (s.polls === 1) s.firstPollAt = Date.now();
        const p = typeof s.pollScript === "function" ? s.pollScript(s.polls, before) : {};
        return JSON.stringify({ n: s.respCount, text: s.respCount > before ? (p.text ?? "page text, not used on the Gemini path") : "", body: "", captcha: false, stop: p.stop === true, selCounts: {} });
      }
      if (S.includes("lastText: (all[all.length - 1]")) return JSON.stringify({ n: s.respCount, lastText: "" });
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
    debugger: { attach() {}, detach() {}, async sendCommand(method, params) { if (method === "Input.dispatchMouseEvent" && s.debuggerWorks && params.type === "mouseReleased") clip.markCopied(); return {}; } },
  };
  return { webContents: wc, isDestroyed: () => false, isFocused: () => false, focus() {}, blur() {}, async loadURL(u) { s.url = u; }, _s: s };
}

async function run({ timeoutMs, inst = {}, pollScript }) {
  const clip = fakeClipboard("COPIED ANSWER");
  const { WebConsult } = req("webconsult.cjs");
  const win = fakeGeminiWindow({ ...GEM_PAGE, pollScript }, clip);
  const c = new WebConsult(tmp(), { clipboard: clip, makeWindow: () => win });
  c.minGapMs = 0;
  c.ketLog = () => {};
  Object.assign(c, inst);
  const captured = [];
  c.copyReadAnswer = async (_win, _wc, _svc, opts) => { captured.push({ ...opts, at: Date.now() }); return { ok: true, text: "x" }; };
  const tAsk = Date.now();
  const r = await c.ask("what is 90+90", { serviceId: "gemini", timeoutMs, editorWaitMs: 800 });
  return { r, captured, firstPollAt: win._s.firstPollAt, tAsk };
}

describe("PATCH 11: Gemini Copy-button wait = min(max, time left - reserve)", () => {
  it("(1) generous deadline -> the wait is the 180000 max", async () => {
    const { r, captured } = await run({ timeoutMs: 600000 });
    expect(r.ok).toBe(true);
    expect(captured.length).toBe(1);
    expect(captured[0].btnWaitMs).toBe(180000);
  }, 30000);

  it("(2) tight deadline -> the wait fits in the time left minus the reserve, never below the floor", async () => {
    const timeoutMs = 30000, reserve = 5000; // old fixed 30000 would NOT fit under "time left - reserve"
    const { r, captured, firstPollAt } = await run({ timeoutMs, inst: { copyBtnReserveMs: reserve } });
    expect(r.ok).toBe(true);
    const cap = captured[0];
    const pollDeadline = firstPollAt + timeoutMs; // the real deadline starts >= ~1 s BEFORE the first poll
    const left = pollDeadline - cap.at;
    expect(cap.btnWaitMs).toBeGreaterThanOrEqual(10000); // the floor
    expect(cap.btnWaitMs).toBeLessThan(30000); // computed, not the old fixed default
    expect(cap.btnWaitMs).toBeLessThanOrEqual(left - reserve); // never past the deadline minus the reserve
    expect(cap.btnWaitMs + (cap.at - firstPollAt)).toBeLessThanOrEqual(timeoutMs); // wait + elapsed never exceeds the deadline
  }, 30000);

  it("(3) deadline already almost used -> the wait is the floor (copyBtnFloorMs)", async () => {
    const { r, captured } = await run({ timeoutMs: 20000, inst: { copyBtnFloorMs: 10000 } });
    expect(r.ok).toBe(true);
    expect(captured[0].btnWaitMs).toBe(10000); // time left - 15000 reserve is below the floor
  }, 30000);

  it("(3b) the floor is overridable: copyBtnFloorMs 4000 -> the wait is 4000", async () => {
    // timeout - reserve = 2000, clearly below the 4000 floor (no timing dependence).
    const { r, captured } = await run({ timeoutMs: 17000, inst: { copyBtnFloorMs: 4000 } });
    expect(r.ok).toBe(true);
    expect(captured[0].btnWaitMs).toBe(4000);
  }, 30000);

  it("(4) c.copyBtnWaitMs override still wins", async () => {
    const { r, captured } = await run({ timeoutMs: 600000, inst: { copyBtnWaitMs: 1234 } });
    expect(r.ok).toBe(true);
    expect(captured[0].btnWaitMs).toBe(1234);
  }, 30000);

  it("(5) the REAL copyReadAnswer path still works (no stub) with copyBtnWaitMs set", async () => {
    const clip = fakeClipboard("COPIED ANSWER");
    const { WebConsult } = req("webconsult.cjs");
    const win = fakeGeminiWindow({ ...GEM_PAGE, clickFails: true, debuggerWorks: true }, clip); // only method c works
    const c = new WebConsult(tmp(), { clipboard: clip, makeWindow: () => win });
    c.minGapMs = 0;
    c.copyBtnWaitMs = 4000;
    const r = await c.ask("what is 90+90", { serviceId: "gemini", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r.ok).toBe(true);
    expect(r.answer).toBe("COPIED ANSWER");
    expect(c.lastCopyMethod).toBe("c");
  }, 30000);
});
