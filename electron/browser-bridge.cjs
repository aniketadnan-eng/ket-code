"use strict";

/**
 * Ket <-> user browser bridge.
 * Uses the Chrome DevTools Protocol (CDP) of a light Chromium browser (Stedding first,
 * then Helium) so Ket Code can open pages in the browser the user really has, read the
 * visible text, and close the tab again. No extra dependencies: Node 22 fetch + WebSocket.
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_PORT = 9222;
const MAX_TEXT_CHARS = 12000;
// Same light flags the browser shortcuts use: fewer renderer processes, no RTX VRAM.
const LIGHT_FLAGS = ["--renderer-process-limit=2", "--process-per-site", "--disable-gpu"];

function candidatePaths() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  return [
    path.join(local, "Stedding", "Application", "chrome.exe"),
    path.join(local, "Programs", "Stedding", "chrome.exe"),
    path.join(pf, "Stedding", "chrome.exe"),
    path.join(local, "Programs", "Helium", "Application", "chrome.exe"),
    path.join(pf, "Helium", "Application", "chrome.exe"),
  ];
}

/** First installed supported browser exe, or null. */
function findBrowser(existing = fs.existsSync, candidates = candidatePaths()) {
  for (const p of candidates) {
    try {
      if (existing(p)) return p;
    } catch { /* keep looking */ }
  }
  return null;
}

/** Flags used when launching the browser for Ket Code. */
function buildLaunchArgs(port = DEFAULT_PORT) {
  return [`--remote-debugging-port=${port}`, "--remote-allow-origins=*", ...LIGHT_FLAGS];
}

function isHttpUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

async function jsonFetch(url, { method = "GET", timeoutMs = 4000 } = {}) {
  const res = await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`browser HTTP ${res.status}`);
  const txt = await res.text();
  try { return JSON.parse(txt); } catch { return txt; }
}

async function debugPortUp(port = DEFAULT_PORT) {
  try {
    const v = await jsonFetch(`http://127.0.0.1:${port}/json/version`, { timeoutMs: 1500 });
    return !!(v && (v.Browser || v.webSocketDebuggerUrl));
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Make sure a CDP-enabled browser is running. If it is already running (the user opened
 * it normally) the debug port is off, so one light relaunch is needed to attach.
 */
async function ensureBrowser({ port = DEFAULT_PORT, timeoutMs = 20000 } = {}) {
  if (await debugPortUp(port)) return { ok: true, launched: false };
  const exe = findBrowser();
  if (!exe) return { ok: false, error: "No supported light browser found (Stedding or Helium)." };
  try {
    const child = spawn(exe, buildLaunchArgs(port), { detached: true, stdio: "ignore" });
    child.unref();
  } catch (e) {
    return { ok: false, error: `Could not start browser: ${e.message}` };
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(400);
    if (await debugPortUp(port)) return { ok: true, launched: true };
  }
  return { ok: false, error: "Browser started but the debug port did not answer." };
}

async function openTab(url, port = DEFAULT_PORT) {
  const ep = `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`;
  let target;
  try {
    target = await jsonFetch(ep, { method: "PUT", timeoutMs: 8000 });
  } catch {
    target = await jsonFetch(ep, { method: "GET", timeoutMs: 8000 });
  }
  if (!target || !target.id || !target.webSocketDebuggerUrl) throw new Error("browser did not return a tab");
  return target;
}

async function closeTab(id, port = DEFAULT_PORT) {
  try {
    await jsonFetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(id)}`, { timeoutMs: 3000 });
  } catch { /* tab already gone */ }
}

function cdpEval(wsUrl, expression, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== "function") { reject(new Error("WebSocket is not available in this runtime")); return; }
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (e) { reject(e); return; }
    let done = false;
    const finish = (fn, arg) => { if (done) return; done = true; clearTimeout(timer); try { ws.close(); } catch { /* closed */ } fn(arg); };
    const timer = setTimeout(() => finish(reject, new Error("browser read timeout")), timeoutMs);
    ws.onopen = () => {
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"));
        if (msg.id !== 1) return;
        if (msg.error) { finish(reject, new Error(msg.error.message || "CDP error")); return; }
        finish(resolve, msg.result && msg.result.result ? msg.result.result.value : undefined);
      } catch { /* ignore unrelated frames */ }
    };
    ws.onerror = () => finish(reject, new Error("browser websocket error"));
  });
}

const PAGE_STATE_EXPR = `(() => ({
  ready: document.readyState,
  title: document.title || "",
  url: location.href,
  text: document.body ? (document.body.innerText || document.body.textContent || "") : ""
}))()`;

/** Wait until the tab has loaded and has some text, then return it (bounded). */
async function readTarget(target, { timeoutMs = 20000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let state = { ready: "", title: "", url: "", text: "" };
  while (Date.now() < deadline) {
    try {
      const s = await cdpEval(target.webSocketDebuggerUrl, PAGE_STATE_EXPR, 5000);
      if (s && typeof s === "object") state = s;
      if (state.ready === "complete" && String(state.text || "").trim().length > 0) break;
    } catch { /* page still navigating */ }
    await sleep(700);
  }
  return state;
}

function capText(text, max = MAX_TEXT_CHARS) {
  const clean = String(text ?? "").replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return clean.length > max ? clean.slice(0, max) + "\n…(trimmed)" : clean;
}

/**
 * Open `url` in the user's browser (background tab), read the visible text, close the tab.
 * Returns { ok, title, url, text, chars } or { ok:false, error }.
 */
async function gather(url, { port = DEFAULT_PORT, timeoutMs = 20000 } = {}) {
  if (!isHttpUrl(url)) return { ok: false, error: "Only http(s) URLs are supported." };
  const ensured = await ensureBrowser({ port });
  if (!ensured.ok) return { ok: false, error: ensured.error };
  let target;
  try {
    target = await openTab(String(url), port);
  } catch (e) {
    return { ok: false, error: `Could not open a browser tab: ${e.message}` };
  }
  try {
    const state = await readTarget(target, { timeoutMs });
    const text = capText(state.text);
    if (!text) return { ok: false, error: "The page returned no readable text.", url: state.url || String(url) };
    return { ok: true, title: state.title || "", url: state.url || String(url), text, chars: text.length };
  } catch (e) {
    return { ok: false, error: `Browser read failed: ${e.message}` };
  } finally {
    await closeTab(target.id, port);
  }
}

module.exports = { DEFAULT_PORT, MAX_TEXT_CHARS, LIGHT_FLAGS, candidatePaths, findBrowser, buildLaunchArgs, isHttpUrl, capText, debugPortUp, ensureBrowser, openTab, closeTab, readTarget, gather };
