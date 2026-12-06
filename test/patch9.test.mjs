// KetCode V5.14.21 PATCH 9 - COPY-READ remembers the last method that worked on this
// WebConsult instance and tries it FIRST on later asks (others stay as fallbacks in the
// original a,b,c,d order). Fresh instances use plain a,b,c,d. Failure stays loud.
// Order of attempted methods is asserted via a shared attempt log, never via elapsed time.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-p9-"));
const req = (m) => require(path.join(appRoot, "electron", m));

function fakeClipboard(scenario) {
  let current = "user's clipboard text";
  const c = {
    writes: [],
    readText() { return current; },
    writeText(t) { c.writes.push(String(t)); current = String(t); },
    markCopied() { current = scenario.clipAnswer; },
    readImage() { return { toDataURL: () => "data:image/png,fake" }; },
    writeImage() { c.imageRestored = true; },
  };
  return c;
}

// Fake Gemini window. Method attempts are recorded in `st.attempts` IN ORDER:
// "a"/"b" = in-page click script ran, "c" = debugger attached, "d" = window focused.
// Flags live on the shared state object so a later ask can flip them (test 3).
function fakeGeminiWindow(st, clip) {
  const q = (src, re) => { const m = String(src).match(re); return m ? JSON.parse(m[1]) : null; };
  const wc = {
    async executeJavaScript(src) {
      const S = String(src);
      if (S.includes("KET-COPYREAD-FIND")) {
        const baseline = q(S, /const baseline = (\d+);/) ?? 0;
        if (st.copyBtn && st.respCount > baseline) return JSON.stringify({ found: true, count: st.respCount, rect: [20, 30] });
        return JSON.stringify({ found: st.copyBtn, count: st.respCount });
      }
      if (S.includes("KET-COPYREAD-CLICK")) {
        st.attempts.push("click"); // method a AND method b's retry both run this script
        if (st.clickFails || !st.copyBtn) return JSON.stringify({ ok: false });
        clip.markCopied();
        return JSON.stringify({ ok: true });
      }
      if (S.includes("captchaVisible")) {
        const before = q(S, /const before = (\d+);/) ?? 0;
        return JSON.stringify({ n: st.respCount, text: st.respCount > before ? (st.pageAnswer ?? "") : "", body: "", captcha: false, stop: false, selCounts: {} });
      }
      if (S.includes("lastText: (all[all.length - 1]")) return JSON.stringify({ n: st.respCount, lastText: "" });
      if (S.includes('return "wait"')) return JSON.stringify("ok");
      if (S.includes("el.focus(); el.click();")) return JSON.stringify("ok");
      if (S.includes("len: t.trim()")) return JSON.stringify({ len: String(st.editorText ?? "").trim().length });
      if (S.includes("edLen")) return JSON.stringify({ edLen: String(st.editorText ?? "").trim().length, url: st.url });
      if (S.includes('return "clicked"')) { st.respCount += 1; st.editorText = ""; st.url = st.url + "/c/fresh"; return JSON.stringify("clicked"); }
      if (S.includes('document.body ? document.body.innerText : ""')) return JSON.stringify("");
      return JSON.stringify(null);
    },
    insertText(t) { st.editorText = String(t); },
    sendInputEvent(ev) { st.lastInput = ev; if (st.focusWorks && ev.type === "mouseUp") { st.attempts.push("d-focus"); clip.markCopied(); } },
    focus() { st.focused = true; },
    blur() { st.blurred = true; },
    isFocused: () => false,
    getURL: () => st.url,
    url: () => st.url,
    session: {
      setPermissionRequestHandler(h) { st.permHandlers = (st.permHandlers ?? []).concat(typeof h === "function" ? "req:fn" : "req:null"); if (typeof h === "function") st.attempts.push("b"); },
      setPermissionCheckHandler(h) { st.permHandlers = (st.permHandlers ?? []).concat(typeof h === "function" ? "chk:fn" : "chk:null"); },
      getPermissionRequestHandler() { return null; },
      getPermissionCheckHandler() { return null; },
    },
    debugger: {
      attached: 0, detached: 0, emu: [],
      attach() { this.attached += 1; st.attempts.push("c"); },
      detach() { this.detached += 1; },
      async sendCommand(method, params) {
        if (method === "Emulation.setFocusEmulationEnabled") this.emu.push(params.enabled);
        if (method === "Input.dispatchMouseEvent" && st.debuggerWorks && params.type === "mouseReleased") clip.markCopied();
        return {};
      },
    },
  };
  const win = {
    webContents: wc,
    isDestroyed: () => false,
    isFocused: () => false,
    focus() { wc.focus(); },
    blur() { wc.blur(); },
    async loadURL(u) { st.url = u; },
    _s: st,
  };
  return win;
}

function makeConsult(st, clip, dataDir = tmp()) {
  const { WebConsult } = req("webconsult.cjs");
  const c = new WebConsult(dataDir, { clipboard: clip, makeWindow: () => fakeGeminiWindow(st, clip) });
  c.minGapMs = 0;
  return { c };
}

const baseSt = (extra = {}) => ({
  url: "https://gemini.google.com/app",
  editorText: "", respCount: 0, copyBtn: true, clickFails: true, // only method c works
  debuggerWorks: true, focusWorks: false, pageAnswer: "scraped text must NOT be used",
  attempts: [], ...extra,
});

const CLIP_ANSWER = "$90+90=180$ Gemini's copied answer";

describe("PATCH 9: COPY-READ remembers the last working method", () => {
  it("(1) fresh instance: first ask tries a,b,c IN ORDER and the ask succeeds", async () => {
    const clip = fakeClipboard({ clipAnswer: CLIP_ANSWER });
    const st = baseSt();
    const { c } = makeConsult(st, clip);
    const r = await c.ask("what is 90+90", { serviceId: "gemini", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r.ok).toBe(true);
    expect(r.answer).toBe(CLIP_ANSWER); // clipboard text verbatim
    expect(st.attempts).toEqual(["click", "b", "click", "c"]); // a(click), b(grant+click), c; d never reached
  }, 30000);

  it("(2) second ask on the SAME instance: the remembered method c is attempted FIRST", async () => {
    const clip = fakeClipboard({ clipAnswer: CLIP_ANSWER });
    const st = baseSt();
    const { c } = makeConsult(st, clip);
    await c.ask("what is 90+90", { serviceId: "gemini", timeoutMs: 20000, editorWaitMs: 800 });
    st.attempts.length = 0; // clear the log between asks
    const r2 = await c.ask("what is 5+5", { serviceId: "gemini", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r2.ok).toBe(true);
    expect(r2.answer).toBe(CLIP_ANSWER);
    expect(c.lastCopyMethod).toBe("c");
    expect(st.attempts).toEqual(["c"]); // c first AND no a/b fallback needed
  }, 30000);

  it("(3) the remembered method failing later falls back a,b,d and still succeeds loudly-or-ok", async () => {
    const clip = fakeClipboard({ clipAnswer: CLIP_ANSWER });
    const st = baseSt();
    const { c } = makeConsult(st, clip);
    await c.ask("what is 90+90", { serviceId: "gemini", timeoutMs: 20000, editorWaitMs: 800 }); // c learned
    st.debuggerWorks = false; // the remembered method stops working
    st.focusWorks = true; // method d copies instead
    st.attempts.length = 0;
    const r2 = await c.ask("what is 18+15", { serviceId: "gemini", timeoutMs: 30000, editorWaitMs: 800 });
    expect(r2.ok).toBe(true); // fallback saved the ask
    expect(r2.answer).toBe(CLIP_ANSWER);
    expect(st.attempts).toEqual(["c", "click", "b", "click", "d-focus"]); // remembered first, then a,b,d
    expect(c.lastCopyMethod).toBe("d"); // the new method that worked is remembered
  }, 40000);

  it("(4) a fresh instance always starts with a,b,c order (no memory leaks across instances)", async () => {
    const clip = fakeClipboard({ clipAnswer: CLIP_ANSWER });
    const st = baseSt();
    const { c } = makeConsult(st, clip);
    await c.ask("what is 90+90", { serviceId: "gemini", timeoutMs: 20000, editorWaitMs: 800 }); // instance 1 learns c
    const st2 = baseSt();
    const { c: c2 } = makeConsult(st2, clip); // a DIFFERENT, fresh instance
    const r2 = await c2.ask("what is 5+5", { serviceId: "gemini", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r2.ok).toBe(true);
    expect(c2.lastCopyMethod).toBe("c"); // set by ITS OWN success, not inherited
    expect(st2.attempts).toEqual(["click", "b", "click", "c"]); // fresh = original order
  }, 30000);
});
