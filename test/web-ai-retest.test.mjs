// KetCode V5.14.3 — the WEB AI retest round. Fresh adversarial tests written AFTER the
// 5.14.3 pack was "done", hunting for bugs the first test pass missed. Three real bugs
// were found by these tests (all fixed in electron/webconsult.cjs):
//   1. a window the user CLOSED (destroyed) was never re-created — every later consult
//      died with "Object has been destroyed" until an app restart
//   2. the whole-consult deadline for a VISIBLE run only budgeted max(login, captcha) —
//      a consult that hit BOTH walls (login first, CAPTCHA after the send) was cut off
//      while the user was still solving
//   3. a superseded (timed-out zombie) consult could still press Enter into the NEWER
//      consult's turn — no stale() check in the send-verification path
// Plus web-pool crash isolation / daily-rollover retests and web-prompt crafting retests.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-wai-"));
const req = (m) => require(path.join(appRoot, "electron", m));

// ---- a faithful fake of the consult window (same page-script contract) ---------------
// s is SHARED mutable site state, so a re-created window (test: destroyed window) sees
// the same conversation. Every script branch mirrors the real injected scripts exactly.
function fakeWindow(s) {
  const qFrom = (src, re) => {
    const m = String(src).match(re);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
  };
  const t0 = Date.now();
  const editorsPresent = () => (s.editors ?? []).length > 0 && Date.now() - t0 >= (s.editorsAfterMs ?? 0);
  const doSend = () => {
    s.sendClicks = (s.sendClicks ?? 0) + 1;
    if (s.captchaAfterSend && !s.captchaHandled) { s.captcha = true; s.captchaHandled = true; return; }
    s.editorText = "";
    s.url = s.urlAfterSend ?? (String(s.url).replace(/\/$/, "") + "/c/fresh");
    const el = (s.responseEls ?? {})[s.answerSel];
    if (el) { el.count += 1; el.lastText = typeof s.answer === "function" ? s.answer(s.sendClicks) : s.answer; }
  };
  const wc = {
    async executeJavaScript(src) {
      const S = String(src);
      if (S.includes("captchaVisible")) { // the answer poll
        const sels = qFrom(S, /const sels = (\[[^\n]*?\]);/) ?? [];
        const before = qFrom(S, /const before = (\d+);/) ?? 0;
        const baseLast = qFrom(S, /const baseLast = ("(?:[^"\\]|\\.)*");/) ?? "";
        let hit = { n: 0, text: "" };
        for (const sel of sels) {
          const el = (s.responseEls ?? {})[sel];
          if (!el || !el.count) continue;
          const txt = String(el.lastText ?? "");
          if (el.count > before || (el.count === before && txt && txt.slice(0, 400) !== baseLast)) { hit = { n: el.count, text: txt }; break; }
          if (!hit.n) hit = { n: el.count, text: "" };
        }
        return JSON.stringify({ ...hit, body: s.body ?? "", captcha: s.captcha === true });
      }
      if (S.includes("verify you are human")) { // pre-send captcha gate (elements + text markers)
        if (s.captcha === true) return JSON.stringify({ hit: "[class*='captcha']" });
        if (String(s.body ?? "").toLowerCase().includes("captcha")) return JSON.stringify({ hit: "captcha" });
        return JSON.stringify(null);
      }
      if (S.includes("elSels")) { // captcha element probe (popAndWait + captchaVisibleNow)
        s.captchaProbes = (s.captchaProbes ?? 0) + 1;
        if (s.captcha === true && s.captchaProbes >= (s.solveAfterCaptcha ?? Infinity)) s.captcha = false;
        return JSON.stringify(s.captcha === true ? { hit: "[class*='captcha']" } : null);
      }
      if (S.includes("log in to continue")) { // login gate
        if (s.loginVisible) return JSON.stringify("selector-hit");
        const texts = qFrom(S, /const texts = (\[[^\n]*?\]);/) ?? null;
        const head = String(s.body ?? "").slice(0, 900);
        if (texts && texts.length && texts.every((x) => head.includes(x))) return JSON.stringify("text-match");
        return JSON.stringify(null);
      }
      if (S.includes("innerText.slice(0, 900)")) { // login wait probe (popAndWait)
        s.loginProbes = (s.loginProbes ?? 0) + 1;
        if (s.loginVisible && s.loginProbes >= (s.solveAfterLogin ?? Infinity)) s.loginVisible = false;
        return JSON.stringify(s.loginVisible === true);
      }
      if (S.includes('return "wait"')) return JSON.stringify(editorsPresent() ? "ok" : "wait");
      if (S.includes("lastText: (all[all.length - 1]")) {
        for (const sel of (qFrom(S, /const sels = (\[[^\n]*?\]);/) ?? [])) {
          const el = (s.responseEls ?? {})[sel];
          if (el && el.count) return JSON.stringify({ n: el.count, lastText: String(el.lastText ?? "").trim().slice(0, 400) });
        }
        return JSON.stringify({ n: 0, lastText: "" });
      }
      if (S.includes("edLen")) return JSON.stringify({ edLen: String(s.editorText ?? "").trim().length, url: s.url });
      if (S.includes("el.focus(); el.click();")) return JSON.stringify(editorsPresent() ? "ok" : "no-editor");
      if (S.includes("len: t.trim()")) return JSON.stringify({ len: String(s.editorText ?? "").trim().length });
      if (S.includes('document.execCommand("insertText"')) {
        const q = qFrom(S, /insertText", false, ((?:"(?:[^"\\]|\\.)*"))\)/);
        if (q != null) s.editorText = q;
        return JSON.stringify("ok");
      }
      if (S.includes("el.constructor.prototype")) {
        const q = qFrom(S, /set\? set\.call\(el, ((?:"(?:[^"\\]|\\.)*"))\) : \(el\.value = ((?:"(?:[^"\\]|\\.)*"))\);/) ?? qFrom(S, /el\.value = ((?:"(?:[^"\\]|\\.)*"));/);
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
    insertText(text) { (s.inserted ??= []).push(String(text).length); if (s.insertTextWorks !== false) s.editorText = String(text); },
    sendInputEvent(ev) { s.lastKey = ev; },
    focus() {},
    getURL() { return s.url; },
    url() { return s.url; },
  };
  const win = {
    webContents: wc,
    async loadURL(u) { (s.loads ??= []).push(u); s.url = u; if (s.loadFails) throw new Error("ERR_INTERNET_DISCONNECTED"); },
    setBounds() {},
    show() { s.shown = (s.shown ?? 0) + 1; },
    hide() { s.hidden = (s.hidden ?? 0) + 1; },
    focus() {},
    isDestroyed() { return Boolean(win._destroyed); },
    _s: s,
  };
  return win;
}

function makeConsult(sc, wins = null) {
  const { WebConsult } = req("webconsult.cjs");
  const c = new WebConsult(tmp(), {
    makeWindow: () => { const w = fakeWindow(sc); if (wins) wins.push(w); return w; },
  });
  c.minGapMs = 0;
  return c;
}

// a SIGNED-IN z.ai home page (deep-cloned fresh per test — responseEls must not leak)
const zai = (over = {}) => {
  const sc = JSON.parse(JSON.stringify({
    url: "https://chat.z.ai/",
    editors: ["textarea#chat-input"],
    sendButtons: ['button[aria-label="Send Message"]'],
    answerSel: ".chat-assistant.markdown-prose",
    responseEls: { ".chat-assistant.markdown-prose": { count: 0, lastText: "" } },
    body: "Home\nG\nNew Chat\nFiles\nShare\nSend a Message\nGLM-5.3-Flash\nGenerated by AI. For reference only.",
    answer: "The answer is 42.",
  }));
  return Object.assign(sc, over);
};

// ---- zombie + window lifecycle ---------------------------------------------------------
describe("webconsult retest — zombie consults + the window lifecycle", () => {
  it("a consult that blows the whole-consult deadline frees busy at once; the zombie NEVER interferes with the next ask", async () => {
    const sc = zai({ sendButtons: [] }); // the send button never fires (site hiccup)
    const c = makeConsult(sc);
    const r1 = await c.ask("please answer this", { serviceId: "zai", timeoutMs: 3000, editorWaitMs: 500, overheadMs: 400 });
    expect(r1.ok).toBe(false);
    expect(r1.reason).toMatch(/whole consult timed out/i);
    expect(c.busy).toBe(false);                 // busy is FREE the moment the deadline hit
    sc.lastKey = null;                          // ignore any key sent during r1 itself
    // the very next consult must win on the same instance (the site recovered)
    sc.sendButtons = ['button[aria-label="Send Message"]'];
    const r2 = await c.ask("what is the answer?", { serviceId: "zai", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r2.ok).toBe(true);
    expect(r2.answer).toBe("The answer is 42.");
    // the superseded zombie must NEVER press Enter into the newer consult's turn
    expect(sc.lastKey).toBeFalsy();
  }, 30000);

  it("a window the user CLOSED is re-created — consults recover without an app restart", async () => {
    const sc = zai();
    const wins = [];
    const c = makeConsult(sc, wins);
    const r1 = await c.ask("first question", { serviceId: "zai", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r1.ok).toBe(true);
    expect(wins.length).toBe(1);
    wins[0]._destroyed = true; // the user closed the popped window (e.g. mid-CAPTCHA)
    const r2 = await c.ask("second question", { serviceId: "zai", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r2.ok).toBe(true);            // OLD CODE: "Object has been destroyed" forever
    expect(r2.answer).toBe("The answer is 42.");
    expect(wins.length).toBe(2);         // a fresh window was made
  }, 30000);

  it("a page that always fails to load returns a clean reason and frees the consult for the next try", async () => {
    const sc = zai({ loadFails: true, url: "about:blank" }); // starts OFF-page, so a real load is needed
    const c = makeConsult(sc);
    const r1 = await c.ask("hello?", { serviceId: "zai", timeoutMs: 10000, editorWaitMs: 800 });
    expect(r1.ok).toBe(false);
    expect(r1.reason).toMatch(/ERR_INTERNET_DISCONNECTED|load/i);
    expect(c.busy).toBe(false);
    sc.loadFails = false; // the network comes back
    const r2 = await c.ask("what is the answer?", { serviceId: "zai", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r2.ok).toBe(true);
    expect(r2.answer).toBe("The answer is 42.");
  }, 30000);
});

// ---- CAPTCHA / login walls in visible mode ---------------------------------------------
describe("webconsult retest — CAPTCHA + login walls in ONE visible consult", () => {
  it("a pre-send CAPTCHA solved on the FIRST probe resumes immediately (no dead waiting)", async () => {
    const sc = zai({ captcha: true, solveAfterCaptcha: 1 });
    const notes = [];
    const t0 = Date.now();
    const c = makeConsult(sc);
    const r = await c.ask("what is the answer?", {
      serviceId: "zai", visible: true, timeoutMs: 15000, editorWaitMs: 600,
      loginWaitMs: 2000, captchaWaitMs: 900000, overheadMs: 1500,
      onUserNotify: (m) => notes.push(m),
    });
    expect(r.ok).toBe(true);
    expect(r.answer).toBe("The answer is 42.");
    expect(notes).toContain("CAPTCHA detected on Z.ai (web) — please solve to continue. The window is open in front of you; Ket resumes automatically once it is solved.");
    expect(sc.shown).toBeGreaterThanOrEqual(1);
    expect(Date.now() - t0).toBeLessThan(14000); // resumed at the first 2 s poll, not the 15 min budget
  }, 30000);

  it("a CAPTCHA the user never solves stays BOUNDED: a clear reason, no hang, busy freed", async () => {
    const sc = zai({ captcha: true }); // never solved
    const c = makeConsult(sc);
    const t0 = Date.now();
    const r = await c.ask("what is the answer?", {
      serviceId: "zai", visible: true, timeoutMs: 3000, editorWaitMs: 400,
      loginWaitMs: 500, captchaWaitMs: 4500, overheadMs: 500,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBeTruthy();
    expect(c.busy).toBe(false);
    expect(Date.now() - t0).toBeLessThan(20000);
  }, 30000);

  it("a login wall AND a post-send CAPTCHA in ONE visible consult: the patient budget covers BOTH human waits", async () => {
    const sc = zai({ loginVisible: true, solveAfterLogin: 2, captchaAfterSend: true, solveAfterCaptcha: 3 });
    const notes = [];
    const c = makeConsult(sc);
    const r = await c.ask("what is the answer?", {
      serviceId: "zai", visible: true, timeoutMs: 9500, editorWaitMs: 600,
      loginWaitMs: 4000, captchaWaitMs: 5000, overheadMs: 1500,
      onUserNotify: (m) => notes.push(m),
    });
    expect(r.ok).toBe(true);          // OLD BUDGET: cut off mid-solve ("timed out after 16 s")
    expect(r.answer).toBe("The answer is 42.");
    expect(notes.some((n) => /Sign-in needed on Z\.ai \(web\) — the window is open in front of you\./.test(n))).toBe(true);
    expect(notes.some((n) => /CAPTCHA detected on Z\.ai \(web\) — please solve to continue\./.test(n))).toBe(true);
    expect(sc.shown).toBeGreaterThanOrEqual(2);    // popped for the login AND the CAPTCHA
    expect(sc.sendClicks).toBe(2);                 // re-sent after the slider was solved
  }, 45000);
});

// ---- answer handling + the deadline arithmetic ------------------------------------------
describe("webconsult retest — answer cap + deadline arithmetic", () => {
  it("a huge answer is capped at maxAnswerChars before it reaches the caller", async () => {
    const sc = zai({ answer: "A".repeat(30000) });
    const c = makeConsult(sc);
    const r = await c.ask("what is the answer?", { serviceId: "zai", timeoutMs: 20000, editorWaitMs: 800, maxAnswerChars: 500 });
    expect(r.ok).toBe(true);
    expect(r.answer.length).toBeLessThanOrEqual(500);
    expect(r.truncated).toBe(true);
  }, 30000);

  it("consultDeadline: a visible run covers BOTH walls in full; an invisible run stays tight", () => {
    const { consultDeadline } = req("webconsult.cjs");
    const base = { timeoutMs: 120000, loginWaitMs: 240000, captchaWaitMs: 900000, editorWaitMs: 15000, overheadMs: 30000 };
    expect(consultDeadline({ ...base, visible: true })).toBe(120000 + 15000 + 30000 + 240000 + 900000);
    expect(consultDeadline({ ...base, visible: false })).toBe(120000 + 15000 + 30000); // walls return at once when invisible
  });
});

// ---- web pool: crash isolation + the daily rollover --------------------------------------
describe("webpool retest — crash isolation + the daily rollover", () => {
  const { WebPool } = req("webpool.cjs");

  it("a CRASHING driver is caught, cooled down after two hits, rotated around, and recovers after the cooldown", async () => {
    let t = 1000000000000;
    const pool = new WebPool(tmp(), {
      createConsult: () => ({ ask: async () => { throw new Error("driver crashed hard"); } }),
      now: () => t, sleepFn: async () => {}, jitterFn: () => 0, minGapMs: 0,
    });
    // rotation spreads failures across services, so the cooldown is forced the way the
    // real app hits it: the SAME service preferred twice in a row
    const r1 = await pool.askText("hello", { prefer: "gemini" });
    expect(r1.ok).toBe(false);
    expect(r1.reason).toMatch(/driver crashed hard/);
    expect(r1.serviceId).toBe("gemini");
    expect(r1.sentChars).toBe(5);
    expect(r1.sentLines).toBe(1);
    const r2 = await pool.askText("hello", { prefer: "gemini" });
    expect(r2.ok).toBe(false);
    expect(r2.serviceId).toBe("gemini");
    expect(r2.cooldownNote).toMatch(/cooling it down for 1 hour/i); // said out loud in the result
    expect(pool.isEligible("gemini", "text")).toBe(false);          // cooling down
    const r3 = await pool.askText("hello");
    expect(r3.serviceId).not.toBe("gemini");                        // rotation, not a dead end
    t += 60 * 60 * 1000 + 1;                                         // the hour passes
    expect(pool.isEligible("gemini", "text")).toBe(true);            // recovered
    const r4 = await pool.askText("hello again", { prefer: "gemini" });
    expect(r4.ok).toBe(false);
    expect(r4.reason).toMatch(/driver crashed hard/);                // the job RAN (no cooldown reason)
  }, 30000);

  it("a NEW DAY resets the counters but keeps the sign-in state and the verified caps", () => {
    const { dayKey } = req("util.cjs");
    const dir = tmp();
    const yesterday = dayKey(new Date(Date.now() - 86400000));
    fs.writeFileSync(path.join(dir, "webpool.json"), JSON.stringify({
      date: yesterday,
      services: { gemini: { enabled: true, signedIn: true, dailyCount: 37, dailyCap: 40, consecutiveFails: 1, cooldownUntil: 0, lastError: "old", caps: { text: "ok", code: "ok", image: "unverified" }, lastUsedAt: 123 } },
      totals: { date: yesterday, requests: 37, codeResponseChars: 1234 },
    }), "utf8");
    const pool = new WebPool(dir, { createConsult: null, sleepFn: async () => {}, jitterFn: () => 0, minGapMs: 0 });
    const g = pool.state.services.gemini;
    expect(g.dailyCount).toBe(0);
    expect(g.consecutiveFails).toBe(0);
    expect(g.signedIn).toBe(true);        // survives the rollover
    expect(g.caps.code).toBe("ok");      // survives the rollover
    expect(pool.state.totals.requests).toBe(0);
    expect(pool.state.date).toBe(dayKey(new Date()));
  });
});

// ---- the crafted web prompts --------------------------------------------------------------
describe("webprompt retest — the crafted prompts", () => {
  const W = req("webprompt.cjs");

  it("the consult prompt is polite, self-contained, and carries the files + the recap", () => {
    const p = W.craftConsultPrompt({
      task: "Summarise chapter 4 of my physics notes.",
      focus: "keep it under 200 words",
      files: [{ rel: "physics/notes.txt", text: "momentum is conserved in a closed system" }],
      history: [{ role: "user", text: "I finished chapter 3 yesterday" }, { role: "assistant", text: "great" }],
    });
    expect(p).toContain("Summarise chapter 4 of my physics notes.");
    expect(p).toMatch(/please/i);
    expect(p).toContain("physics/notes.txt");
    expect(p).toContain("momentum is conserved");
    expect(p).toContain("I finished chapter 3 yesterday");
    expect(p).toMatch(/thank you/i);
    expect(p).toContain("keep it under 200 words");
  });

  it("secrets NEVER enter a web prompt, and the whole prompt is capped", () => {
    const p = W.craftConsultPrompt({ task: "please explain this key: sk-abcdefghijklmnop1234567890" });
    expect(p).not.toContain("sk-abcdefghijklmnop1234567890");
    expect(p).toMatch(/sk-<REDACTED>/);
    const huge = W.craftConsultPrompt({ task: "x".repeat(90000) });
    expect(huge.length).toBeLessThan(24000); // the whole prompt stays inside the budget
  });

  it("the fix-advice prompt embeds the EXACT error verbatim", () => {
    const p = W.craftFixAdvicePrompt({ task: "run my tests", failedTool: "terminal", error: "SyntaxError: Unexpected token '}' at line 42 of app.js" });
    expect(p).toContain("SyntaxError: Unexpected token '}' at line 42 of app.js");
    expect(p).toMatch(/please/i);
  });

  it("the fix prompt keeps the original spec prompt and the digest verbatim", () => {
    const p = W.craftFixPrompt("SPEC: build a calculator app", "tests failed: 3 errors in math.js");
    expect(p).toContain("SPEC: build a calculator app");
    expect(p).toContain("tests failed: 3 errors in math.js");
  });

  it("the Web-button help prompt frames the ask politely with the user's text", () => {
    const p = W.craftWebHelpPrompt({ userText: "how do I centre a div?" });
    expect(p).toContain("how do I centre a div?");
    expect(p).toMatch(/please|appreciate/i);
  });
});
