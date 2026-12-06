// KetCode V5.14.5 — the REAL web-uploads round. Fresh tests for the three headline
// features, written to break them before the user's machine ever sees them:
//   1. REAL file uploads into the web chats (file-input → drag-drop → paste, each
//      VERIFIED by the attachment chip before the next route is tried; a refused
//      file is never an error — the ask continues and reports it honestly)
//   2. Self review: the user's order (z.ai → ChatGPT → Gemini) with the ACTUAL zip
//      uploaded as a real file on every attempt
//   3. The AHA BOARD tutor engine (topic / exam prep / homework) — homework NEVER
//      asks for the answer, one hint at a time, reveal only on an explicit give-up
// Plus: webpool passthrough, the agent's file-first routing + media back, the
// attachment prompt, and the webdrop storage guards.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-5145-"));
const req = (m) => require(path.join(appRoot, "electron", m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the fake consult window (the same page-script contract as the shipped driver) ----
function fakeWindow(s) {
  const qFrom = (src, re) => {
    const m = String(src).match(re);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
  };
  const fileNameFrom = (src) => {
    const m = String(src).match(/new File\(\[bytes\], ("(?:[^"\\]|\\.)*")/);
    return m ? JSON.parse(m[1]) : null;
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
      // ---- V5.14.5: the media probe (images/files the web AI sent BACK) ----
      if (S.includes("web-image-")) {
        s.mediaProbes = (s.mediaProbes ?? 0) + 1;
        return JSON.stringify({ items: (s.media ?? []).slice(0, 4) });
      }
      // ---- V5.14.5: the attachment chip probe ----
      if (S.includes("composer-thumb")) {
        s.chipProbes = (s.chipProbes ?? 0) + 1;
        const wanted = qFrom(S, /const wanted = (\[[^\n]*?\]);/) ?? [];
        if ((s.uploadingProbesLeft ?? 0) > 0) { s.uploadingProbesLeft -= 1; return JSON.stringify({ ok: false, uploading: true }); }
        if (s.chipShows === false) return JSON.stringify({ ok: false });
        const hit = wanted.find((n) => (s.uploaded ?? []).includes(n));
        return JSON.stringify(hit ? { ok: true, via: `name:${hit}` } : { ok: false });
      }
      // ---- V5.14.5: the three upload routes (each really carries the File) ----
      if (S.includes("target.files = dt.files")) {                       // route A: the composer's file input
        const name = fileNameFrom(S);
        if (!s.fileInput) return JSON.stringify({ ok: false, error: "no-file-input" });
        (s.uploaded ??= []).push(name);
        (s.routes ??= []).push("input");
        return JSON.stringify({ ok: true, via: "file-input" });
      }
      if (S.includes("new DragEvent")) {                                 // route B: drag-and-drop
        const name = fileNameFrom(S);
        if (!s.dropWorks) return JSON.stringify({ ok: false, error: "drop-dispatch-failed" });
        (s.uploaded ??= []).push(name);
        (s.routes ??= []).push("drop");
        return JSON.stringify({ ok: true, via: "drop" });
      }
      if (S.includes("new ClipboardEvent")) {                            // route C: paste (images)
        const name = fileNameFrom(S);
        if (!s.pasteWorks) return JSON.stringify({ ok: false, error: "paste not supported here" });
        (s.uploaded ??= []).push(name);
        (s.routes ??= []).push("paste");
        return JSON.stringify({ ok: true, via: "paste" });
      }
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
      if (S.includes("verify you are human")) {
        if (s.captcha === true) return JSON.stringify({ hit: "[class*='captcha']" });
        if (String(s.body ?? "").toLowerCase().includes("captcha")) return JSON.stringify({ hit: "captcha" });
        return JSON.stringify(null);
      }
      if (S.includes("elSels")) {
        s.captchaProbes = (s.captchaProbes ?? 0) + 1;
        if (s.captcha === true && s.captchaProbes >= (s.solveAfterCaptcha ?? Infinity)) s.captcha = false;
        return JSON.stringify(s.captcha === true ? { hit: "[class*='captcha']" } : null);
      }
      if (S.includes("log in to continue")) {
        if (s.loginVisible) return JSON.stringify("selector-hit");
        const texts = qFrom(S, /const texts = (\[[^\n]*?\]);/) ?? null;
        const head = String(s.body ?? "").slice(0, 900);
        if (texts && texts.length && texts.every((x) => head.includes(x))) return JSON.stringify("text-match");
        return JSON.stringify(null);
      }
      if (S.includes("innerText.slice(0, 900)")) {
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

function makeConsult(sc) {
  const { WebConsult } = req("webconsult.cjs");
  const c = new WebConsult(tmp(), { makeWindow: () => fakeWindow(sc) });
  c.minGapMs = 0;
  return c;
}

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

const pdfB64 = () => Buffer.from("%PDF-1.4\n%fake but perfectly sized pdf bytes for the upload test\n%%EOF").toString("base64");

// ------------------------------------------------ 1. webconsult: REAL file uploads
describe("V5.14.5 webconsult — REAL file uploads into the web chats", () => {
  it("uploads a PDF through the composer's file input, VERIFIES the chip, then asks — the result reports it attached", async () => {
    const sc = zai({ fileInput: true });
    const c = makeConsult(sc);
    const notes = [];
    const r = await c.ask("Please solve the attached PDF", {
      serviceId: "zai", timeoutMs: 8000, editorWaitMs: 500,
      attachments: [{ name: "homework.pdf", mime: "application/pdf", b64: pdfB64() }],
      attachConfirmMs: 800,
      onUserNotify: (m) => notes.push(m),
    });
    expect(r.ok).toBe(true);
    expect(r.answer).toBe("The answer is 42.");
    expect(r.attached).toEqual(["homework.pdf"]);          // the chip was VERIFIED before asking
    expect(sc.uploaded).toContain("homework.pdf");          // the file-input route really ran
    expect(sc.routes).toEqual(["input"]);                   // the first route worked — no fallbacks burned
    expect(sc.chipProbes).toBeGreaterThanOrEqual(1);
    expect(notes.some((n) => /Uploading homework\.pdf to Z\.ai \(web\)/.test(n))).toBe(true);
  }, 30000);

  it("a chat with NO file input falls back to drag-and-drop — the zip uploads via drop", async () => {
    const sc = zai({ fileInput: false, dropWorks: true });
    const c = makeConsult(sc);
    const r = await c.ask("Please review the attached zip", {
      serviceId: "zai", timeoutMs: 8000, editorWaitMs: 500,
      attachments: [{ name: "ketcode-self.zip", mime: "application/zip", b64: pdfB64() }],
      attachConfirmMs: 700,
    });
    expect(r.ok).toBe(true);
    expect(r.attached).toEqual(["ketcode-self.zip"]);
    expect(sc.routes).toEqual(["drop"]);                   // the input route was unavailable, drop carried it
  }, 30000);

  it("a screenshot on a chat with no input and no drop lands via the PASTE route", async () => {
    const sc = zai({ fileInput: false, dropWorks: false, pasteWorks: true });
    const c = makeConsult(sc);
    const r = await c.ask("What is in this screenshot?", {
      serviceId: "zai", timeoutMs: 8000, editorWaitMs: 500,
      attachments: [{ name: "screenshot.png", mime: "image/png", b64: pdfB64() }],
      attachConfirmMs: 700,
    });
    expect(r.ok).toBe(true);
    expect(r.attached).toEqual(["screenshot.png"]);
    expect(sc.routes).toEqual(["paste"]);                  // images paste, exactly like a real screenshot
  }, 30000);

  it("a chat that refuses EVERY route is NOT an error — the ask continues and reports attachFailed honestly", async () => {
    const sc = zai({ fileInput: false, dropWorks: false, pasteWorks: false });
    const c = makeConsult(sc);
    const r = await c.ask("Please explain the attached file", {
      serviceId: "zai", timeoutMs: 8000, editorWaitMs: 500,
      attachments: [{ name: "notes.pdf", mime: "application/pdf", b64: pdfB64() }],
      attachConfirmMs: 600,
    });
    expect(r.ok).toBe(true);                               // the refusal never kills the ask
    expect(r.answer).toBe("The answer is 42.");
    expect(r.attachFailed.map((f) => f.name)).toEqual(["notes.pdf"]);
    expect(r.attachFailed[0].error).toMatch(/did not confirm/i);
    expect(r.attached).toEqual([]);
  }, 30000);

  it("a slow upload (\"uploading…\" state) is waited out PATIENTLY — the chip deadline extends, never an error", async () => {
    const sc = zai({ fileInput: true, uploadingProbesLeft: 2 });   // two probes say "still uploading…"
    const c = makeConsult(sc);
    const t0 = Date.now();
    const r = await c.ask("solve it please", {
      serviceId: "zai", timeoutMs: 9000, editorWaitMs: 500,
      attachments: [{ name: "big-scan.pdf", mime: "application/pdf", b64: pdfB64() }],
      attachConfirmMs: 1200, attachUploadMs: 6000,
    });
    expect(r.ok).toBe(true);                               // waited out, not an error
    expect(r.attached).toEqual(["big-scan.pdf"]);
    expect(sc.chipProbes).toBeGreaterThanOrEqual(3);       // it kept polling through the uploading state
    expect(Date.now() - t0).toBeGreaterThan(2500);          // it genuinely waited
  }, 45000);

  it("an upload that never confirms stays BOUNDED: both routes are tried, then the ask continues — busy freed, no hang", async () => {
    const sc = zai({ fileInput: true, chipShows: false, dropWorks: true }); // routes run, chip never shows
    const c = makeConsult(sc);
    const t0 = Date.now();
    const r = await c.ask("explain it", {
      serviceId: "zai", timeoutMs: 8000, editorWaitMs: 500,
      attachments: [{ name: "ghost.pdf", mime: "application/pdf", b64: pdfB64() }],
      attachConfirmMs: 600,
    });
    expect(r.ok).toBe(true);                               // a refused upload is a fact, not a failure
    expect(r.attachFailed.map((f) => f.name)).toEqual(["ghost.pdf"]);
    expect(sc.routes).toEqual(["input", "drop"]);           // both routes really got their turn
    expect(c.busy).toBe(false);
    expect(Date.now() - t0).toBeLessThan(20000);            // bounded — the deadline arithmetic holds
  }, 45000);

  it("oversized/empty attachments are rejected up front (never enter the page) and reported in attachFailed", async () => {
    const sc = zai({ fileInput: true });
    const c = makeConsult(sc);
    const r = await c.ask("solve", {
      serviceId: "zai", timeoutMs: 8000, editorWaitMs: 500,
      attachments: [
        { name: "empty.pdf", mime: "application/pdf", b64: "" },
        { name: "huge.pdf", mime: "application/pdf", b64: "A".repeat(9 * 1024 * 1024) },
        { name: "fine.pdf", mime: "application/pdf", b64: pdfB64() },
      ],
      attachConfirmMs: 700,
    });
    expect(r.ok).toBe(true);
    expect(r.attached).toEqual(["fine.pdf"]);
    expect(r.attachFailed.map((f) => f.name).sort()).toEqual(["empty.pdf", "huge.pdf"]);
    expect(sc.uploaded).toEqual(["fine.pdf"]);              // only the good file touched the page
  }, 30000);

  it("wantMedia: the images/files the web AI sent BACK are captured in result.media (and only when asked)", async () => {
    const media = [{ kind: "image", name: "web-image-1.png", mime: "image/png", b64: Buffer.from("p".repeat(120)).toString("base64") }];
    const sc = zai({ fileInput: true, media });
    const c = makeConsult(sc);
    const r1 = await c.ask("edit this picture for me", {
      serviceId: "zai", timeoutMs: 8000, editorWaitMs: 500,
      attachments: [{ name: "cat.png", mime: "image/png", b64: pdfB64() }],
      attachConfirmMs: 700, wantMedia: true,
    });
    expect(r1.ok).toBe(true);
    expect(r1.media?.length).toBe(1);                       // the returned file came BACK with the answer
    expect(r1.media[0].b64).toBe(media[0].b64);
    // without wantMedia the probe never runs (normal asks stay cheap)
    const sc2 = zai({ media });
    const c2 = makeConsult(sc2);
    const r2 = await c2.ask("just a text question", { serviceId: "zai", timeoutMs: 8000, editorWaitMs: 500 });
    expect(r2.ok).toBe(true);
    expect(r2.media).toBeUndefined();
    expect(sc2.mediaProbes ?? 0).toBe(0);
  }, 30000);

  it("the attachment budget feeds the whole-consult deadline (uploads get real time, bounded)", () => {
    const { consultDeadline, attachBudgetMs, normalizeAttachments } = req("webconsult.cjs");
    expect(attachBudgetMs([])).toBe(0);
    expect(attachBudgetMs([{ name: "a.pdf" }])).toBe(105000);
    expect(attachBudgetMs([{}, {}, {}, {}, {}])).toBe(285000);            // 60s + 5x45s, still under the 6-min cap
    const base = { timeoutMs: 120000, editorWaitMs: 15000, overheadMs: 30000, visible: false };
    expect(consultDeadline({ ...base, attachMs: 105000 })).toBe(120000 + 15000 + 30000 + 105000);
    const n = normalizeAttachments(Array.from({ length: 9 }, (_, i) => ({ name: `f${i}`, mime: "application/pdf", b64: pdfB64() })));
    expect(n.files.length).toBe(3);                                       // at most 3 ride at once
  });
});

// ------------------------------------------------ 2. webpool: attachments ride through
describe("V5.14.5 webpool — attachments + wantMedia ride through to the driver", () => {
  it("passes attachments + wantMedia to the consult and logs the file names in the send log", async () => {
    const { WebPool } = req("webpool.cjs");
    const dir = tmp();
    const seen = [];
    const pool = new WebPool(dir, {
      createConsult: () => ({
        ask: async (prompt, opts) => {
          seen.push({ prompt, opts });
          return { ok: true, answer: "here you go", service: "ChatGPT (web)", attached: opts.attachments?.map((a) => a.name) ?? [], media: [{ kind: "image", name: "web-image-1.png", mime: "image/png", b64: "QUJD" }] };
        },
      }),
      now: () => 1750000000000, sleepFn: async () => {}, jitterFn: () => 0, minGapMs: 0,
    });
    const r = await pool.askText("solve this", {
      prefer: "chatgpt", attachments: [{ name: "scan.pdf", mime: "application/pdf", b64: pdfB64() }], wantMedia: true,
    });
    expect(r.ok).toBe(true);
    expect(r.serviceId).toBe("chatgpt");
    expect(seen[0].opts.attachments[0].name).toBe("scan.pdf");     // the driver got the real upload
    expect(seen[0].opts.wantMedia).toBe(true);
    expect(r.attached).toEqual(["scan.pdf"]);                      // passthrough both ways
    expect(r.media.length).toBe(1);
    const log = fs.readFileSync(path.join(dir, "web-sends.log"), "utf8");
    expect(log).toContain("1 file(s): scan.pdf");                  // the send log tells the truth
  }, 30000);
});

// ------------------------------------------------ 3. selfreview: the user's order + the real zip
describe("V5.14.5 selfreview — z.ai first, then ChatGPT, then Gemini, with the ACTUAL zip uploaded", () => {
  const S = req("selfreview.cjs");

  function fakeApp(dir) {
    const app = path.join(dir, "app");
    fs.mkdirSync(path.join(app, "electron"), { recursive: true });
    fs.mkdirSync(path.join(app, "src"), { recursive: true });
    fs.mkdirSync(path.join(app, "test"), { recursive: true });
    fs.writeFileSync(path.join(app, "electron", "util.cjs"), "function pick(a) { return a[0]; }\nmodule.exports = { pick };\n");
    fs.writeFileSync(path.join(app, "src", "tiny.jsx"), "export const X = 1;\n");
    fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "fake", version: "1.0.0", main: "electron/main.cjs" }, null, 2));
    return app;
  }
  const okDeps = () => ({
    execGate: async () => ({ ok: true, skipped: false, exit: 0 }),
    suiteGate: async () => ({ ok: true, skipped: false, exit: 0, summary: "10 passed" }),
  });

  it("z.ai fails → ChatGPT answers: the zip is ATTACHED on BOTH attempts, and the result reports the winner + zipUploaded", async () => {
    const dir = tmp();
    const sr = new S.SelfReview({ appPath: fakeApp(dir), dataDir: path.join(dir, "data") });
    const calls = [];
    let zipName = "";
    const pool = {
      isEligible: () => true,
      async askCode(prompt, opts) {
        calls.push({ prompt, opts });
        if (calls.length === 1) return { ok: false, reason: "Z.ai (web) — the whole consult timed out after 600 s" };
        return { ok: true, service: "ChatGPT (web)", serviceId: "chatgpt", answer: "Everything looks good — nothing to tweak.", attached: opts.attachments?.map((a) => a.name) ?? [] };
      },
    };
    const notes = [];
    const r = await sr.run({ pool, onNote: (m) => notes.push(m), ...okDeps() });
    zipName = path.basename(r.outboundZip);
    expect(calls.length).toBe(2);                                    // z.ai first, then ChatGPT
    expect(calls[0].opts.prefer).toBe("zai");                        // the user's order, exactly
    expect(calls[1].opts.prefer).toBe("chatgpt");
    for (const c of calls) {
      expect(c.opts.attachments.length).toBe(1);                     // the ACTUAL zip on every attempt
      expect(c.opts.attachments[0].mime).toBe("application/zip");
      expect(c.opts.attachments[0].name).toBe(zipName);
      expect(c.opts.attachments[0].b64.length).toBeGreaterThan(100);  // real bytes, not a name
    }
    expect(r.ok).toBe(true);
    expect(r.noChanges).toBe(true);
    expect(r.zipUploaded).toBe(true);                                 // the chat CONFIRMED the upload
    expect(notes.some((n) => /Asking zai for the review with the zip attached/i.test(n))).toBe(true);
    expect(notes.some((n) => /zai could not review it/i.test(n))).toBe(true);
    // the prompt says the zip is attached (so the AI knows to look at it)
    expect(calls[0].prompt).toMatch(/attached the same source as a real zip file/i);
  }, 30000);

  it("a chat that does not CONFIRM the zip upload is not a failure — the review continues on the inlined sources, honestly", async () => {
    const dir = tmp();
    const sr = new S.SelfReview({ appPath: fakeApp(dir), dataDir: path.join(dir, "data") });
    const pool = {
      isEligible: () => true,
      async askCode() { return { ok: true, service: "Z.ai (web)", answer: "Clean — no changes needed." }; },  // no `attached`
    };
    const notes = [];
    const r = await sr.run({ pool, onNote: (m) => notes.push(m), ...okDeps() });
    expect(r.ok).toBe(true);
    expect(r.zipUploaded).toBe(false);                                // honest: not confirmed
    expect(notes.some((n) => /did not confirm the zip upload/i.test(n))).toBe(true);
  }, 30000);

  it("ineligible services are skipped; when NONE in the order is eligible, one pool-picked attempt is made", async () => {
    const dir = tmp();
    const sr = new S.SelfReview({ appPath: fakeApp(dir), dataDir: path.join(dir, "data") });
    const calls = [];
    const pool = {
      isEligible: () => false,                                         // z.ai, ChatGPT, Gemini all unavailable
      async askCode(prompt, opts) { calls.push(opts); return { ok: false, reason: "no service answered" }; },
    };
    const notes = [];
    const r = await sr.run({ pool, onNote: (m) => notes.push(m), ...okDeps() });
    expect(calls.length).toBe(1);                                      // the pool-picked fallback, exactly once
    expect(calls[0].prefer).toBeUndefined();
    expect(r.ok).toBe(false);
    expect(notes.some((n) => /whichever web AI is free/i.test(n))).toBe(true);
  }, 30000);

  it("sendZip:false sends the inlined sources only (no attachment payload)", async () => {
    const dir = tmp();
    const sr = new S.SelfReview({ appPath: fakeApp(dir), dataDir: path.join(dir, "data") });
    const calls = [];
    const pool = {
      isEligible: () => true,
      async askCode(prompt, opts) { calls.push({ prompt, opts }); return { ok: true, service: "Z.ai (web)", answer: "Everything looks good — nothing to tweak." }; },
    };
    const r = await sr.run({ pool, sendZip: false, ...okDeps() });
    expect(r.ok).toBe(true);
    expect(calls[0].opts.attachments).toEqual([]);                     // no zip riding along
    expect(calls[0].prompt).not.toMatch(/attached the same source as a real zip/i);
  }, 30000);
});

// ------------------------------------------------ 4. the agent: files force the web route + media back
describe("V5.14.5 agent — a message with files goes to a web AI first, and the media comes back", () => {
  const agents = req("agent.cjs");
  const providers = req("providers.cjs");
  const origComplete = providers.complete;
  const origCwf = providers.completeWithFallback;
  afterEach(() => { providers.complete = origComplete; providers.completeWithFallback = origCwf; });

  function ctxWith(webPool) {
    const settings = {
      get: () => ({
        pipeline: { rounds: 1, maxSteps: 5, stallSec: 20 },
        agents: { enabled: false },
        webconsult: { enabled: true, autoOnFailure: true },
      }),
    };
    return { settings, projectDir: tmp(), dataDir: tmp(), webPool, usage: { record() {}, isCapped: () => false }, roleModelId: () => "" };
  }
  const entry = { id: "a", name: "freepool", url: "http://127.0.0.1:1/v1", protocol: "openai", model: "m1", apiKey: "k" };
  const pdfFile = { name: "hw.pdf", mime: "application/pdf", b64: pdfB64(), size: 4096, text: "Solve: 2x + 5 = 17 — show every step." };

  it("AUTO mode + files: the web consult runs FIRST with the REAL upload and the crafted attachment prompt; media flows back to the chat", async () => {
    const sent = [];
    const media = [{ kind: "image", name: "web-image-1.png", mime: "image/png", b64: "QUJDREVG" }];
    const pool = {
      askText: async (prompt, opts) => {
        sent.push({ prompt, opts });
        return { ok: true, answer: "Here is the worked solution, step by step.", service: "ChatGPT (web)", attached: ["hw.pdf"], media };
      },
    };
    providers.complete = async () => "nope";   // decider fails: files still force the web route
    providers.completeWithFallback = async (cfg) => ({ text: "Final answer: the local model summarised the web AI's solution." });
    const events = [];
    const r = await agents.runTurn({
      history: [], userText: "solve the attached pdf", mode: "ask", entries: [entry], primaryId: "a",
      settings: ctxWith(pool).settings, ctx: ctxWith(pool), routeMode: "auto", files: [pdfFile],
      onEvent: (e) => events.push(e),
    });
    expect(sent.length).toBe(1);                                     // the web consult went FIRST
    expect(sent[0].opts.attachments[0].name).toBe("hw.pdf");         // with the REAL upload
    expect(sent[0].opts.wantMedia).toBe(true);                        // media asked for
    expect(sent[0].prompt).toMatch(/hw\.pdf/);                        // the attachment prompt names it
    expect(sent[0].prompt).toMatch(/solve the attached pdf/);        // the user's ask, verbatim
    expect(sent[0].prompt).toMatch(/2x \+ 5 = 17/);                   // the extracted PDF text rides along
    expect(sent[0].prompt).toMatch(/please/i);                       // polite, always
    expect(r.text).toContain("local model summarised");
    expect(r.media.length).toBe(1);                                   // the media reaches the turn result
    expect(events.some((e) => Array.isArray(e.media) && e.media.length === 1)).toBe(true);  // and the chat UI event
  }, 30000);

  it("SELF mode + files: the web AI is NEVER contacted, but the PDF text still reaches the local models", async () => {
    const sent = [];
    const pool = { askText: async (p) => { sent.push(p); return { ok: true, answer: "x" }; } };
    const capturedMsgs = [];
    providers.complete = async () => "nope";
    providers.completeWithFallback = async (cfg) => { capturedMsgs.push(cfg.messages); return { text: "worked it out locally" }; };
    const r = await agents.runTurn({
      history: [], userText: "solve the attached pdf", mode: "ask", entries: [entry], primaryId: "a",
      settings: ctxWith(pool).settings, ctx: ctxWith(pool), routeMode: "self", files: [pdfFile],
      onEvent: () => {},
    });
    expect(sent.length).toBe(0);                                     // SELF never touches a web AI
    const sys = capturedMsgs[0].filter((m) => m.role === "system").map((m) => m.text).join("\n");
    expect(sys).toMatch(/The user attached 1 file\(s\)/);            // the names ride along
    expect(sys).toMatch(/hw\.pdf/);
    expect(sys).toMatch(/2x \+ 5 = 17/);                             // the extracted PDF text too
    expect(r.text).toContain("worked it out locally");
  }, 30000);
});

// ------------------------------------------------ 5. the attachment prompt
describe("V5.14.5 webprompt — the crafted attachment prompt", () => {
  const W = req("webprompt.cjs");
  it("names the files, carries the user's ask + the extracted PDF text, stays polite and scrubbed", () => {
    const p = W.craftAttachmentPrompt({
      userText: "solve modify enhance — whatever it takes",
      files: [{ name: "scan.pdf", mime: "application/pdf", text: "chapter 4: momentum is conserved" }, { name: "shot.png", mime: "image/png" }],
    });
    expect(p).toMatch(/please/i);
    expect(p).toContain("scan.pdf");
    expect(p).toContain("shot.png");
    expect(p).toContain("solve modify enhance — whatever it takes");
    expect(p).toContain("momentum is conserved");                    // the PDF text rides along
    expect(p).toMatch(/thank you/i);
  });
  it("secrets never ride along, and the whole prompt is capped", () => {
    const p = W.craftAttachmentPrompt({ userText: "here is my key sk-abcdefghijklmnop1234567890", files: [{ name: "a.pdf", mime: "application/pdf", text: "x".repeat(90000) }] });
    expect(p).not.toContain("sk-abcdefghijklmnop1234567890");
    expect(p.length).toBeLessThan(26000);
  });
});

// ------------------------------------------------ 6. webdrop storage guards
describe("V5.14.5 webdrop — the on-disk half of the round trip", () => {
  const wd = req("webdrop.cjs");
  it("sanitizes names (no traversal, no junk), saves real bytes, and contains every path it hands out", () => {
    expect(wd.sanitizeName("..\\..\\evil.exe")).toBe("evil.exe");
    expect(wd.sanitizeName("../../etc/passwd")).toBe("passwd");
    expect(wd.sanitizeName("")).toBe("file");
    expect(wd.sanitizeName("my notes (final) v2.pdf")).toBe("my notes (final) v2.pdf");
    const dir = tmp();
    const r = wd.saveB64(dir, { name: "pic.png", mime: "image/png", b64: Buffer.from("pngbytes").toString("base64") }, { sub: "webmedia", prefix: "m-" });
    expect(r.ok).toBe(true);
    expect(fs.existsSync(r.file)).toBe(true);
    expect(fs.readFileSync(r.file).toString()).toBe("pngbytes");
    expect(wd.isInside(dir, r.file)).toBe(true);
    expect(wd.isInside(dir, path.join(dir, "..", "escape.png"))).toBe(false);
  });
  it("refuses empty and oversized payloads with a clean reason", () => {
    const dir = tmp();
    expect(wd.saveB64(dir, { name: "empty.png", b64: "" }).ok).toBe(false);
    const big = wd.saveB64(dir, { name: "huge.bin", b64: "A".repeat(12 * 1024 * 1024) });
    expect(big.ok).toBe(false);
    expect(big.error).toMatch(/too big/i);
  });
});

// ------------------------------------------------ 7. the AHA BOARD tutor contracts
describe("V5.14.5 ahaboard — the intuitive tutor engine", () => {
  const A = req("ahaboard.cjs");

  it("HOMEWORK never asks for the answer: start + hint + check all carry the no-answer contract", () => {
    const start = A.ahaPrompt({ mode: "homework", phase: "start", userText: "2x + 5 = 17" });
    expect(start).toMatch(/DO NOT/i);
    expect(start).toMatch(/hint 1/i);
    expect(start).toMatch(/one small hint at a time/i);
    expect(start).toContain("2x + 5 = 17");
    const hint = A.ahaPrompt({ mode: "homework", phase: "hint", hints: 3 });
    expect(hint).toMatch(/no answer/i);
    expect(hint).toMatch(/HINT 4/);
    const check = A.ahaPrompt({ mode: "homework", phase: "check", attempt: "x = 22" });
    expect(check).toContain("x = 22");
    expect(check).toMatch(/no direct answer/i);                       // even a check never leaks it
  });

  it("HOMEWORK reveals only on an explicit give-up, and the reveal prompt says so", () => {
    const reveal = A.ahaPrompt({ mode: "homework", phase: "reveal" });
    expect(reveal).toMatch(/FULL solution/i);
    expect(reveal).toMatch(/I give up/i);
  });

  it("TOPIC teaches part by part: PART 1 only, a check question, differently-on-request, and free questions", () => {
    const s = A.ahaPrompt({ mode: "topic", phase: "start", topic: "derivatives" });
    expect(s).toMatch(/PART 1 ONLY/i);
    expect(s).toMatch(/derivatives/);
    expect(s).toMatch(/check question/i);
    expect(s).toMatch(/max ~150 words/i);
    const next = A.ahaPrompt({ mode: "topic", phase: "next", topic: "derivatives", part: 3, parts: 6 });
    expect(next).toMatch(/PART 3 of 6/);
    const again = A.ahaPrompt({ mode: "topic", phase: "again", topic: "derivatives", part: 2 });
    expect(again).toMatch(/completely different way/i);
    expect(again).toMatch(/PART 2/);
    const ask = A.ahaPrompt({ mode: "topic", phase: "ask", topic: "derivatives", part: 4, userText: "why does the chain rule work?" });
    expect(ask).toContain("why does the chain rule work?");
  });

  it("EXAM PREP: key point by key point with the classic traps, then a one-question-at-a-time quiz", () => {
    const s = A.ahaPrompt({ mode: "exam", phase: "start", userText: "my notes about genetics", hasFile: true });
    expect(s).toMatch(/EVERY key point, ONE at a time/i);
    expect(s).toMatch(/classic trap/i);
    expect(s).toMatch(/attached to this message/i);                  // the notes/PDF rides as a real file
    expect(s).toContain("my notes about genetics");
    const q = A.ahaPrompt({ mode: "exam", phase: "quiz" });
    expect(q).toMatch(/ONE question at a time/i);
    const a = A.ahaPrompt({ mode: "exam", phase: "answer", attempt: "Punnett square" });
    expect(a).toContain("Punnett square");
    expect(a).toMatch(/was I right/i);
  });

  it("parses the PART header contract and clamps nonsense", () => {
    expect(A.parsePartHeader("Idea first.\nPART 2 of 6")).toEqual({ part: 2, parts: 6 });
    expect(A.parsePartHeader("PART 3/7")).toEqual({ part: 3, parts: 7 });
    expect(A.parsePartHeader("no header here")).toBe(null);
    expect(A.parsePartHeader("PART 40 of 99")).toEqual({ part: 40, parts: 8 });   // the total clamps (max 8)
    expect(A.parsePartHeader("PART 0 of 2")).toEqual({ part: 1, parts: 2 });
  });

  it("the state machine: reveal is homework-only, hints count up, next never runs past the end, inactive boards do nothing", () => {
    const st = A.ahaInitialState();
    expect(st.active).toBe(false);
    const started = A.nextAhaState({ ...st, mode: "topic" }, { type: "start" });
    expect(started.active).toBe(true);
    // topic mode can NEVER reveal (the give-up is a homework-only escape hatch)
    expect(A.nextAhaState({ ...started, part: 3 }, { type: "reveal" }).phase).not.toBe("revealed");
    // homework hints count up
    const hw = A.nextAhaState({ ...started, mode: "homework" }, { type: "hint" });
    expect(hw.hints).toBe(1);
    expect(A.nextAhaState(hw, { type: "hint" }).hints).toBe(2);
    expect(A.nextAhaState(hw, { type: "reveal" }).phase).toBe("revealed");
    // next clamps at the end
    const s5 = { ...started, part: 5, parts: 6 };
    expect(A.nextAhaState(s5, { type: "next" }).part).toBe(6);
    expect(A.nextAhaState({ ...s5, part: 6 }, { type: "next" }).part).toBe(6);   // never past the last part
    // an inactive board ignores everything but start/reset
    expect(A.nextAhaState(st, { type: "next" }).part).toBe(1);
    expect(A.nextAhaState(st, { type: "hint" }).hints).toBe(0);
    // the 3 modes are exactly the product
    expect(A.AHA_MODES.map((m) => m.id)).toEqual(["topic", "exam", "homework"]);
  });
});
