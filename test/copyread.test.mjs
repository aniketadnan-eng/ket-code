// KetCode V5.14.21 — COPY-READ tests (Gemini only). The ask() Gemini path must return
// the EXACT text Gemini's own Copy button put on the clipboard, read in the MAIN
// process — no page-text scraping, no cleanAnswer, no maxAnswerChars truncation, and
// a LOUD failure (no silent scraper fallback). The user's clipboard is always restored.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-cr-"));
const req = (m) => require(path.join(appRoot, "electron", m));

// ---- a fake clipboard (injectable via the constructor option) -------------------------
function fakeClipboard(scenario) {
  let current = scenario.clipInitial ?? "user's clipboard text";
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

// ---- a fake Gemini window that answers the COPY-READ + typing/send page scripts -------
function fakeGeminiWindow(scenario, clip) {
  const s = {
    respCount: 0,          // model-response elements on the page
    copyBtn: true,         // exact-"Copy" button visible in the last response
    clickFails: false,     // method a/b: in-page click does nothing
    debuggerWorks: false,  // method c: CDP mouse click copies
    focusWorks: false,     // method d: real input events copy
    ...scenario,
  };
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
        return JSON.stringify({ n: s.respCount, text: s.respCount > before ? (s.pageAnswer ?? "") : "", body: "", captcha: false, stop: false, selCounts: {} });
      }
      if (S.includes("lastText: (all[all.length - 1]")) return JSON.stringify({ n: s.respCount, lastText: "" }); // baseline count
      if (S.includes('return "wait"')) return JSON.stringify("ok"); // editor is there
      if (S.includes("el.focus(); el.click();")) return JSON.stringify("ok"); // focus editor
      if (S.includes("len: t.trim()")) return JSON.stringify({ len: String(s.editorText ?? "").trim().length }); // typing landed
      if (S.includes("edLen")) return JSON.stringify({ edLen: String(s.editorText ?? "").trim().length, url: s.url });
      if (S.includes('return "clicked"')) { s.respCount += 1; s.editorText = ""; s.url = s.url + "/c/fresh"; return JSON.stringify("clicked"); } // send button
      if (S.includes('document.body ? document.body.innerText : ""')) return JSON.stringify("");
      return JSON.stringify(null);
    },
    insertText(t) { s.editorText = String(t); },
    sendInputEvent(ev) { s.lastInput = ev; if (s.focusWorks && ev.type === "mouseUp") clip.markCopied(); },
    focus() { s.focused = true; },
    blur() { s.blurred = true; },
    isFocused: () => false,
    getURL: () => s.url,
    url: () => s.url,
    session: {
      setPermissionRequestHandler(h) { s.permHandlers = (s.permHandlers ?? []).concat(typeof h === "function" ? "req:fn" : "req:null"); },
      setPermissionCheckHandler(h) { s.permHandlers = (s.permHandlers ?? []).concat(typeof h === "function" ? "chk:fn" : "chk:null"); },
      getPermissionRequestHandler() { return null; },
      getPermissionCheckHandler() { return null; },
    },
    debugger: {
      attached: 0, detached: 0, emu: [],
      attach() { this.attached += 1; },
      detach() { this.detached += 1; },
      async sendCommand(method, params) {
        if (method === "Emulation.setFocusEmulationEnabled") this.emu.push(params.enabled);
        if (method === "Input.dispatchMouseEvent" && s.debuggerWorks && params.type === "mouseReleased") clip.markCopied();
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
    async loadURL(u) { s.url = u; },
    _s: s,
  };
  return win;
}

const GEM_SVC = { id: "gemini", name: "Gemini (web)", url: "https://gemini.google.com/app" };

function makeConsult(scenario, clip, dataDir = tmp()) {
  const { WebConsult } = req("webconsult.cjs");
  const c = new WebConsult(dataDir, { makeWindow: null, clipboard: clip });
  c.minGapMs = 0;
  const win = fakeGeminiWindow(scenario, clip);
  c.win = win;
  return { c, win };
}

// ---- unit tests of copyReadAnswer ------------------------------------------------------
describe("COPY-READ: copyReadAnswer (clipboard borrow/restore, click methods)", () => {
  it("method a works: returns the copied text VERBATIM and restores the user's clipboard", async () => {
    const clip = fakeClipboard({ clipAnswer: "$90 + 90 = 180$\n\nRetry\nThought for 5 seconds" });
    const { c, win } = makeConsult({ respCount: 1, debuggerWorks: false }, clip);
    const r = await c.copyReadAnswer(win, win.webContents, GEM_SVC, { sels: ["model-response .markdown"], baseline: 0, btnWaitMs: 2000, readMs: 500 });
    expect(r.ok).toBe(true);
    expect(r.text).toBe("$90 + 90 = 180$\n\nRetry\nThought for 5 seconds"); // UNMODIFIED — chrome lines a cleaner would strip survive
    expect(clip.writes.at(-1)).toBe("user's clipboard text"); // sentinel written, then user text restored in the finally
    expect(clip.writes.filter((w) => w.startsWith("KET-COPY-READ-SENTINEL-")).length).toBe(1);
    expect(win._s.permHandlers ?? []).toEqual([]); // method a needed no permission grant
  }, 15000);

  it("method order: a fails, c (debugger + focus emulation) succeeds, d never runs", async () => {
    const clip = fakeClipboard({ clipAnswer: "copied via CDP" });
    const { c, win } = makeConsult({ respCount: 1, clickFails: true, debuggerWorks: true, focusWorks: true }, clip);
    const r = await c.copyReadAnswer(win, win.webContents, GEM_SVC, { sels: ["model-response .markdown"], baseline: 0, btnWaitMs: 2000, readMs: 400 });
    expect(r.ok).toBe(true);
    expect(r.text).toBe("copied via CDP");
    expect(win._s.lastInput).toBeUndefined(); // method d (real input events) was never reached
    expect(win.webContents.debugger.emu).toContain(true);  // focus emulation turned ON
    expect(win.webContents.debugger.emu).toContain(false); // and OFF again in the finally
    expect(win.webContents.debugger.detached).toBe(win.webContents.debugger.attached);
    expect(clip.writes.at(-1)).toBe("user's clipboard text");
  }, 15000);

  it("button missing -> loud failure before the clipboard is touched", async () => {
    const clip = fakeClipboard({});
    const { c, win } = makeConsult({ copyBtn: false }, clip);
    const r = await c.copyReadAnswer(win, win.webContents, GEM_SVC, { sels: ["model-response .markdown"], baseline: 0, btnWaitMs: 1200, readMs: 200 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/copy button/i);
    expect(clip.writes).toEqual([]); // nothing was borrowed when there is nothing to copy
  }, 15000);

  it("baseline guard: the old response is still the only one -> error, never the old text", async () => {
    const clip = fakeClipboard({ clipAnswer: "THE OLD ANSWER" });
    const { c, win } = makeConsult({ respCount: 0, copyBtn: false }, clip);
    const r = await c.copyReadAnswer(win, win.webContents, GEM_SVC, { sels: ["model-response .markdown"], baseline: 0, btnWaitMs: 1200, readMs: 200 });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("THE OLD ANSWER");
    expect(clip.writes).toEqual([]);
  }, 15000);

  it("clipboard never changes -> loud error after all four methods, clipboard + focus restored", async () => {
    const clip = fakeClipboard({});
    const { c, win } = makeConsult({ respCount: 1, clickFails: true }, clip);
    const r = await c.copyReadAnswer(win, win.webContents, GEM_SVC, { sels: ["model-response .markdown"], baseline: 0, btnWaitMs: 2000, readMs: 200 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/never changed the clipboard/);
    expect(clip.writes.at(-1)).toBe("user's clipboard text"); // restored even on total failure
    expect(win._s.permHandlers).toContain("req:fn"); // method b granted permissions…
    expect(win._s.permHandlers).toContain("req:null"); // …and revoked them again
    expect(win.webContents.debugger.emu).toContain(true); // method c ran
    expect(win._s.focused).toBe(true); // method d focused the window…
    expect(win._s.blurred).toBe(true); // …and gave focus back
  }, 20000);

  it("PATCH 6: log contains tried, head, and tail fields", async () => {
    const logs = [];
    const clip = fakeClipboard({ clipAnswer: "Line 1\nLine 2\nLine 3" });
    const { c, win } = makeConsult({ respCount: 1, clickFails: true, debuggerWorks: true }, clip);
    c.ketLog = (msg) => logs.push(msg);
    const r = await c.copyReadAnswer(win, win.webContents, GEM_SVC, { sels: ["model-response .markdown"], baseline: 0, btnWaitMs: 2000, readMs: 400 });
    expect(r.ok).toBe(true);
    const okLog = logs.find((l) => typeof l === "string" && l.startsWith("COPY-READ ok"));
    expect(okLog).toBeTruthy();
    expect(okLog).toContain("tried=a:fail,b:fail,c:ok");
    expect(okLog).toContain('head="Line 1\\nLine 2\\nLine 3"');
    expect(okLog).toContain('tail="Line 1\\nLine 2\\nLine 3"');
  });
});

// ---- integration through ask(): the Gemini answer path ---------------------------------
describe("COPY-READ through ask(): exact text, no cleanAnswer, no truncation", () => {
  const GEM_PAGE = {
    url: "https://gemini.google.com/app",
    editors: ["rich-textarea .ql-editor"],
    sendButtons: ['button[aria-label="Send"]'],
    answerSel: "model-response .markdown",
    responseEls: { "model-response .markdown": { count: 0, lastText: "" } },
  };

  it("the Gemini answer is the clipboard text VERBATIM (chrome lines survive, no truncation)", async () => {
    const longTail = " Explanation ".repeat(400); // > any maxAnswerChars a caller passes
    const clipAnswer = "$90+90=180$\nCopy\nRetry\nThought for 5 seconds" + longTail;
    const clip = fakeClipboard({ clipAnswer });
    const { WebConsult } = req("webconsult.cjs");
    const c = new WebConsult(tmp(), { clipboard: clip, makeWindow: () => fakeGeminiWindow({ ...GEM_PAGE, pageAnswer: "scraped text must NOT be used" }, clip) });
    c.minGapMs = 0;
    const r = await c.ask("what is 90+90", { serviceId: "gemini", timeoutMs: 20000, editorWaitMs: 800, maxAnswerChars: 50 });
    expect(r.ok).toBe(true);
    expect(r.answer).toBe(clipAnswer); // verbatim: no cleanAnswer, no truncation
    expect(r.answer.length).toBe(clipAnswer.length); // maxAnswerChars=50 did NOT cut it
  }, 30000);

  it("a COPY-READ failure is LOUD: ok:false with 'Web AI failed: …', not a scraped answer", async () => {
    const clip = fakeClipboard({});
    const { WebConsult } = req("webconsult.cjs");
    const c = new WebConsult(tmp(), { clipboard: clip, makeWindow: () => fakeGeminiWindow({ ...GEM_PAGE, copyBtn: false, pageAnswer: "scraped junk" }, clip) });
    c.minGapMs = 0;
    c.copyBtnWaitMs = 1200; // test-only: fail fast instead of the live 30 s button wait
    const r = await c.ask("what is 90+90", { serviceId: "gemini", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/Web AI failed:.+, try again/);
    expect(r.reason).not.toContain("scraped junk"); // no silent scraper fallback
  }, 30000);
});

// ---- V5.14.21 PATCH 4: run the REAL page scripts against a tiny fake DOM -----------------
// The ask() path hands `sels` to copyReadAnswer as an ALREADY-stringified JSON literal.
// The first COPY-READ build stringified it again, the page got a string instead of an
// array, and the live wait loop reported "no Copy button" for 30 s while every fake-based
// test stayed green. These tests capture the actual script text, check it parses, and
// execute it so `for (const sel of sels)` really walks selectors.
function tinyDom({ responses = 1, copyBtn = true, noModelResponseTag = false } = {}) {
  const asked = []; // every selector string the page script hands to querySelectorAll
  const mk = (tag, aria = null) => {
    const el = { tag, aria, children: [], parent: null, clicked: 0 };
    el.getAttribute = (n) => (n === "aria-label" && aria != null ? aria : null);
    el.getBoundingClientRect = () => ({ x: 5, y: 10, width: 32, height: 32 });
    el.scrollIntoView = () => {};
    el.click = () => { el.clicked += 1; };
    el.closest = (sel) => { for (let n = el; n; n = n.parent) if (sel.split(", ").includes(n.tag)) return n; return null; };
    Object.defineProperty(el, "parentElement", { get: () => el.parent }); // the script's root.parentElement fallback
    el.querySelectorAll = (sel) => { const out = []; const walk = (n) => { for (const c of n.children) { if (sel === "button" && c.tag === "button") out.push(c); walk(c); } }; walk(el); return out; };
    return el;
  };
  const roots = [];
  for (let i = 0; i < responses; i += 1) {
    // Faithful to the real page: the .markdown answer block is NESTED inside its response
    // container, and the action buttons are siblings of it inside the same container.
    // noModelResponseTag: no <model-response> custom element, so the script MUST go
    // through the `sels` fallback loop (it then gets the .markdown block, and walks up).
    const mr = mk(noModelResponseTag ? "conversation-turn" : "model-response");
    const md = mk("div"); md.parent = mr; mr.children.push(md);
    if (copyBtn || i < responses - 1) { const b = mk("button", "Copy"); b.parent = mr; mr.children.push(b); }
    const cb = mk("button", "Copy code"); const pre = mk("pre"); pre.parent = mr; pre.children.push(cb); cb.parent = pre; mr.children.push(pre);
    roots.push(mr);
  }
  const style = { display: "block", visibility: "visible" };
  const document = {
    querySelectorAll: (sel) => {
      asked.push(String(sel));
      if (sel === "model-response") return noModelResponseTag ? [] : roots;
      if (sel === "model-response .markdown") return roots.map((r) => r.children[0]);
      return []; // any other selector (e.g. a stray character from a string) matches nothing
    },
  };
  return { document, getComputedStyle: () => style, roots, asked };
}

// Runs the REAL captured script (the exact askJs wrapper text the page receives) in the
// fake DOM, unmodified. Returns what the driver's parseJs would see (JSON.parse once)
// plus the list of selectors the script asked the DOM for.
async function runCaptured(script, dom) {
  new vm.Script(script); // (a) the captured script must parse
  const raw = await vm.runInNewContext(script, { ...dom, JSON, Math });
  return { out: JSON.parse(raw), asked: dom.asked }; // askJs stringifies once; parseJs parses once
}

async function captureScript(clip, marker, scenario = {}) {
  const { c, win } = makeConsult({ respCount: 1, ...scenario }, clip);
  let script = null;
  const orig = win.webContents.executeJavaScript.bind(win.webContents);
  win.webContents.executeJavaScript = async (src, u) => { if (String(src).includes(marker) && script === null) script = String(src); return orig(src, u); };
  await c.copyReadAnswer(win, win.webContents, GEM_SVC, { sels: '["model-response .markdown"]', baseline: 0, btnWaitMs: 800, readMs: 100 });
  return script;
}

describe("COPY-READ PATCH 4: the real page script gets sels as an ARRAY (double-stringify regression)", () => {
  it("find script: parses, `sels` is an ARRAY, and it really finds the Copy button", async () => {
    const script = await captureScript(fakeClipboard({ clipAnswer: "x" }), "KET-COPYREAD-FIND");
    expect(script).toBeTruthy();
    // no <model-response> tag here, so the script MUST use the `sels` fallback loop
    const dom = tinyDom({ noModelResponseTag: true });
    const { out, asked } = await runCaptured(script, dom);
    // (b) `sels` was an ARRAY: the loop handed the DOM whole selectors. With a string it
    // would have asked for single characters like "[" and '"'.
    expect(asked).toContain("model-response .markdown");
    expect(asked.every((s) => s.length > 1)).toBe(true);
    expect(out.found).toBe(true); // `for (const sel of sels)` walked a real selector
    expect(out).toEqual({ found: true, count: 1, mr: 0, aria: ["Copy", "Copy code"], cands: 1, visCands: 1, rect: [21, 26] }); // mr:0 = no model-response tag on this page by design
  }, 15000);

  it("click script: parses and clicks the Copy button element", async () => {
    const clip = fakeClipboard({ clipAnswer: "x" });
    // click only runs after the find loop, and only when the find succeeded
    const script = await captureScript(clip, "KET-COPYREAD-CLICK");
    expect(script).toBeTruthy();
    const dom = tinyDom();
    const { out } = await runCaptured(script, dom);
    expect(out).toEqual({ ok: true });
    expect(dom.roots[0].children[1].clicked).toBe(1); // the "Copy" button, not "Copy code"
    expect(dom.roots[0].children[2].children[0].clicked).toBe(0);
  }, 15000);

  it("regression: sels as an ARRAY and as an already-stringified JSON string both give a working script", async () => {
    for (const sels of [["model-response .markdown"], '["model-response .markdown"]']) {
      const clip = fakeClipboard({ clipAnswer: "x" });
      const { c, win } = makeConsult({ respCount: 1 }, clip);
      let script = null;
      const orig = win.webContents.executeJavaScript.bind(win.webContents);
      win.webContents.executeJavaScript = async (src, u) => { if (String(src).includes("KET-COPYREAD-FIND") && script === null) script = String(src); return orig(src, u); };
      const r = await c.copyReadAnswer(win, win.webContents, GEM_SVC, { sels, baseline: 0, btnWaitMs: 800, readMs: 100 });
      expect(r.ok).toBe(true);
      const { out, asked } = await runCaptured(script, tinyDom({ noModelResponseTag: true })); // force the sels loop
      expect(asked).toContain("model-response .markdown");
      expect(asked.every((s) => s.length > 1)).toBe(true);
      expect(out.found).toBe(true);
    }
  }, 15000);

  it("no double-encoded result: the driver's parseJs sees an OBJECT with found:true", async () => {
    const script = await captureScript(fakeClipboard({ clipAnswer: "x" }), "KET-COPYREAD-FIND");
    const { out } = await runCaptured(script, tinyDom());
    expect(typeof out).toBe("object"); // a string here = the inner script returned JSON.stringify(...)
    expect(out.found).toBe(true);
    expect(out.cands).toBe(1);
  }, 15000);

  it("with NO model-response on the page the script reports found:false instead of throwing", async () => {
    const script = await captureScript(fakeClipboard({ clipAnswer: "x" }), "KET-COPYREAD-FIND");
    const { out } = await runCaptured(script, tinyDom({ responses: 0 }));
    expect(out.found).toBe(false);
    expect(out.mr).toBe(0);
    expect(out.error).toBeUndefined(); // a string-for-sels would throw "is not a valid selector" -> {error}
  }, 15000);
});

// ---- V5.14.21 PATCH 2: the pool never silently rotates away from a NAMED service -------
describe("COPY-READ: webpool no silent rotation for a named service", () => {
  function makePool() {
    const calls = [];
    const { WebPool } = req("webpool.cjs");
    const pool = new WebPool(tmp(), {
      createConsult: () => ({
        async ask(prompt, { serviceId } = {}) {
          calls.push(serviceId);
          return serviceId === "gemini"
            ? { ok: false, reason: "Web AI failed: test failure, try again", service: "Gemini (web)" }
            : { ok: true, answer: "CHATGPT-SILENT-ANSWER", service: "ChatGPT (web)" };
        },
        async askImage(...a) { return this.ask(...a); },
      }),
      sleepFn: async () => {},
      jitterFn: () => 0,
      minGapMs: 0,
    });
    return { pool, calls };
  }

  it("while the named service is eligible it is used (normal path)", async () => {
    const { pool, calls } = makePool();
    const r = await pool.askText("hi", { prefer: "gemini" });
    expect(r.ok).toBe(false); // the fake gemini fails…
    expect(calls).toEqual(["gemini"]); // …but only GEMINI was asked
    expect(JSON.stringify(r)).not.toContain("CHATGPT-SILENT-ANSWER");
  }, 15000);

  // PATCH 5 CHANGED this test's expected behaviour (it was: "refuses loudly while cooling
  // down"). A NAMED service now BYPASSES the cooldown and is tried again; it still never
  // rotates to ChatGPT, and the failure is still the loud "Web AI failed" error.
  it("after the named service fails into cooldown, the next named ask BYPASSES the cooldown (no rotation)", async () => {
    const { pool, calls } = makePool();
    await pool.askText("hi", { prefer: "gemini" }); // fail #1
    await pool.askText("hi", { prefer: "gemini" }); // fail #2 -> cooldown armed
    expect(pool.state.services.gemini.cooldownUntil).toBeGreaterThan(0);
    const r = await pool.askText("hi", { prefer: "gemini" });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/^Web AI failed: /); // the REAL failure, not a "cooling down" refusal
    expect(JSON.stringify(r)).not.toContain("CHATGPT-SILENT-ANSWER"); // no silent rotation
    expect(calls).toEqual(["gemini", "gemini", "gemini"]); // gemini was tried a 3rd time; ChatGPT never
  }, 15000);

  it("PATCH 5: the named-service bypass lifts the cooldown and persists it", async () => {
    const { pool, calls } = makePool();
    await pool.askText("hi", { prefer: "gemini" });
    await pool.askText("hi", { prefer: "gemini" });
    expect(pool.state.services.gemini.cooldownUntil).toBeGreaterThan(0);
    await pool.askText("hi", { prefer: "gemini" }); // bypass
    expect(pool.state.services.gemini.cooldownUntil).toBe(0); // lifted…
    const onDisk = JSON.parse(fs.readFileSync(path.join(pool.stateFile), "utf8"));
    expect(onDisk.services.gemini.cooldownUntil).toBe(0); // …and persisted (survives restart)
    expect(calls.length).toBe(3);
  }, 15000);

  it("PATCH 5: the bypass does NOT override a real limit — a DISABLED named service still refuses loudly", async () => {
    const { pool, calls } = makePool();
    pool.state.services.gemini.enabled = false;
    pool.persist();
    const r = await pool.askText("hi", { prefer: "gemini" });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/Gemini \(web\) is not available right now \(disabled in Settings\)/);
    expect(calls).toEqual([]); // nothing ran, on any service
    expect(JSON.stringify(r)).not.toContain("CHATGPT-SILENT-ANSWER");
  }, 15000);

  it("PATCH 5: the bypass does NOT override the daily cap", async () => {
    const { pool, calls } = makePool();
    pool.state.services.gemini.dailyCap = 1;
    pool.state.services.gemini.dailyCount = 1;
    pool.persist();
    const r = await pool.askText("hi", { prefer: "gemini" });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/at its daily cap/);
    expect(calls).toEqual([]);
  }, 15000);

  it("PATCH 5: an UNNAMED request still respects the cooldown and auto-rotates", async () => {
    const { pool, calls } = makePool();
    await pool.askText("hi", { prefer: "gemini" });
    await pool.askText("hi", { prefer: "gemini" }); // gemini now cooling down
    expect(pool.state.services.gemini.cooldownUntil).toBeGreaterThan(0);
    const r = await pool.askText("hi"); // NO prefer -> cooldown is honoured
    expect(r.ok).toBe(true);
    expect(r.answer).toBe("CHATGPT-SILENT-ANSWER");
    expect(calls).toEqual(["gemini", "gemini", "chatgpt"]); // rotated away from the cooling service
    expect(pool.state.services.gemini.cooldownUntil).toBeGreaterThan(0); // cooldown NOT lifted by an unnamed ask
  }, 15000);
});
