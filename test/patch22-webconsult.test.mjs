// KetCode PATCH 22 - WebConsult resume + chatUrl capture.
// Behavior tests of the REAL WebConsult class with a fake window (getURL/loadURL),
// in the same style as test/copyread.test.mjs.
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const req = createRequire(import.meta.url);
const { WebConsult } = req("../electron/webconsult.cjs");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket22wc-"));
const CHAT_URL = "https://chatgpt.com/c/abc12345";
const HOME = "https://chatgpt.com/";

function fakeWin(startUrl) {
  let url = startUrl;
  return {
    loads: [],
    isDestroyed: () => false,
    get cur() { return url; },
    setUrl(u) { url = u; },
    webContents: { getURL: () => url },
    async loadURL(u) { this.loads.push(u); url = u; },
  };
}

function mk(dir = tmp()) {
  const win = fakeWin(HOME);
  const c = new WebConsult(dir, { makeWindow: () => win });
  c.minGapMs = 0;
  c.ketLog = () => {};
  return { c, win };
}

describe("patch 22 - ensureWindow resume semantics", () => {
  it("C1 no resumeUrl: window already on home -> no load (as before)", async () => {
    const { c, win } = mk();
    await c.ensureWindow("https://chatgpt.com/");
    expect(win.loads.length).toBe(0);
  });

  it("C2 no resumeUrl: window on /c/x -> loads home (as before)", async () => {
    const { c, win } = mk();
    win.setUrl(CHAT_URL);
    await c.ensureWindow("https://chatgpt.com/");
    expect(win.loads).toEqual(["https://chatgpt.com/"]);
  });

  it("C3 resumeUrl set: window already on resumeUrl -> NO load", async () => {
    const { c, win } = mk();
    win.setUrl(CHAT_URL);
    await c.ensureWindow("https://chatgpt.com/", CHAT_URL);
    expect(win.loads.length).toBe(0);
  });

  it("C4 resumeUrl set: window elsewhere -> loads resumeUrl", async () => {
    const { c, win } = mk();
    await c.ensureWindow("https://chatgpt.com/", CHAT_URL);
    expect(win.loads).toEqual([CHAT_URL]);
  });
});

describe("patch 22 - askCore captures chatUrl", () => {
  it("C5 ok + chatgpt + valid /c/<id> url -> result.chatUrl", async () => {
    const { c, win } = mk();
    c.askCoreInner = async () => ({ ok: true, answer: "x", service: "ChatGPT" });
    c.win = win;
    win.setUrl(CHAT_URL);
    const r = await c.askCore("q", { serviceId: "chatgpt" });
    expect(r.ok).toBe(true);
    expect(r.chatUrl).toBe(CHAT_URL);
  });

  it("C6 ok + chatgpt + home url -> no chatUrl", async () => {
    const { c, win } = mk();
    c.askCoreInner = async () => ({ ok: true, answer: "x", service: "ChatGPT" });
    c.win = win;
    win.setUrl(HOME);
    const r = await c.askCore("q", { serviceId: "chatgpt" });
    expect(r.ok).toBe(true);
    expect("chatUrl" in r).toBe(false);
  });

  it("C7 ok:false -> no chatUrl even with a valid url", async () => {
    const { c, win } = mk();
    c.askCoreInner = async () => ({ ok: false, reason: "boom", service: "ChatGPT" });
    c.win = win;
    win.setUrl(CHAT_URL);
    const r = await c.askCore("q", { serviceId: "chatgpt" });
    expect(r.ok).toBe(false);
    expect("chatUrl" in r).toBe(false);
  });

  it("C8 gemini -> no chatUrl even with a valid /c/<id> url", async () => {
    const { c, win } = mk();
    c.askCoreInner = async () => ({ ok: true, answer: "x", service: "Gemini" });
    c.win = win;
    win.setUrl(CHAT_URL);
    const r = await c.askCore("q", { serviceId: "gemini" });
    expect(r.ok).toBe(true);
    expect("chatUrl" in r).toBe(false);
  });
});
