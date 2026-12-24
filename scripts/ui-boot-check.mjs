#!/usr/bin/env node
"use strict";

/* Headless mount check for the FULL UI preview (scripts/ui-preview.cjs).
   Electron cannot start in a sandbox, so this mounts dist/ui.html + dist/app.js in
   jsdom against a running preview server and asserts the things a human would click:
   the shell renders, seeded sessions appear, a real Engine v2 turn streams into the
   DOM, the tool/diff events render, the tier override holds, and Settings -> Models
   classifies entries.

     npm run preview:check              # boots its own preview server, then checks it
     node scripts/ui-boot-check.mjs http://127.0.0.1:4173   # attach to one already running

   jsdom is a dev-time convenience only: it is not a dependency of the app, install it
   with `npm i --no-save jsdom` when you want to run this. */

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = process.argv[2] || process.env.PREVIEW_URL || "http://127.0.0.1:4173";

/* Attach to a preview server that is already up; otherwise start one for this run so the
   check is a single command. A server we start is a child of this process, so it must die
   with it (the demo providers bind :8080/:20128, which would otherwise linger). */
let child = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reachable = async () => {
  try { return (await fetch(`${base}/harness.json`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
};
if (!(await reachable())) {
  if (!fs.existsSync(path.join(ROOT, "dist", "app.js"))) {
    console.log("dist/app.js missing — building the renderer first");
    const built = spawnSync(process.execPath, ["scripts/build-renderer.cjs"], { cwd: ROOT, encoding: "utf8" });
    if (built.status !== 0) { console.error(built.stderr || "build failed"); process.exit(2); }
  }
  const port = new URL(base).port || "4173";
  console.log(`no preview server on :${port} — starting one`);
  child = spawn(process.execPath, ["scripts/ui-preview.cjs", "--port", port], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 60 && !(await reachable()); i++) await sleep(250);
  if (!(await reachable())) { console.error("the preview server did not come up"); child.kill("SIGKILL"); process.exit(2); }
}
const stopChild = () => { if (child) { try { child.kill("SIGTERM"); } catch { /* gone */ } child = null; } };
process.on("exit", stopChild);
process.on("SIGINT", () => { stopChild(); process.exit(130); });

let JSDOM;
try {
  ({ JSDOM } = await import("jsdom"));
} catch {
  console.error("jsdom is not installed. Run: npm i --no-save jsdom");
  process.exit(2);
}

const read = (f) => fs.readFileSync(path.join(ROOT, "dist", f), "utf8");
const dom = new JSDOM(read("ui.html"), { url: `${base}/`, pretendToBeVisual: true, runScripts: "outside-only" });
const { window } = dom;
const doc = window.document;

/* The bridge talks to the preview server with fetch + EventSource; jsdom ships neither.
   fetch only needs an absolute URL, EventSource needs a real implementation, because the
   streamed tokens arrive over it and a stub would silently hide the whole chat path. */
window.fetch = (input, init) => fetch(String(input).startsWith("http") ? String(input) : base + String(input), init);

const streams = [];
window.EventSource = class FakeEventSource {
  constructor(url) {
    this.url = String(url);
    this.readyState = 1;
    this.frames = [];
    this.handlers = new Map();
    this.ctrl = new AbortController();
    streams.push(this);
    this.pump().catch(() => { /* the stream ends with the page */ });
  }
  addEventListener(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.handlers.get(type)?.delete(fn); }
  close() { this.closed = true; this.ctrl.abort(); }
  async pump() {
    // The preview hub only ever sends `data: <json>\n\n` frames, i.e. the default event type.
    const res = await fetch(this.url.startsWith("http") ? this.url : base + this.url, { signal: this.ctrl.signal });
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let cut;
      while ((cut = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        let type = "message";
        let data = "";
        for (const line of frame.split("\n")) {
          if (line.startsWith("event: ")) type = line.slice(7).trim();
          else if (line.startsWith("data: ")) data += line.slice(6);
        }
        if (!data) continue;
        let payload;
        try { payload = JSON.parse(data); } catch { continue; }
        this.frames.push(type);
        const listeners = [this[`on${type}`], ...(this.handlers.get(type) ?? [])].filter((fn) => typeof fn === "function");
        for (const fn of listeners) {
          try { fn({ type, data: payload, lastEventId: "" }); } catch { /* a listener owns its errors */ }
        }
      }
    }
  }
};
window.addEventListener("error", (e) => console.log("  [renderer error]", e.message));

window.eval(read("preview-manifest.js"));
window.eval(read("preview-bridge.js"));
if (!window.__BRIDGE_MANIFEST__) throw new Error("preview manifest did not load");
window.eval(read("app.js"));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const text = () => doc.body?.textContent || "";
const has = (...needles) => needles.every((n) => text().includes(n));

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  if (ok) pass += 1; else fail += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const harnessTurns = async () => (await (await fetch(`${base}/harness.json`)).json()).turns;
const lastTurn = async () => (await harnessTurns()).slice(-1)[0];

/** Type into a React-controlled textarea, click Send, and wait for that turn to finish.
    tallyTurn fills the entry only when the engine returns, so a turn with a `tier` is the
    honest "done" signal — waiting on DOM text alone races the stream. */
async function send(textValue) {
  const beforeId = (await lastTurn())?.id ?? 0;
  const charsBefore = text().length;
  const box = doc.getElementById("box");
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
  setter.call(box, textValue);
  box.dispatchEvent(new window.Event("input", { bubbles: true }));
  await wait(300);
  const sendBtn = doc.getElementById("send");
  if (!sendBtn) throw new Error("composer has no #send button");
  sendBtn.click();
  let turn = null;
  for (let i = 0; i < 150; i++) {
    const t = await lastTurn();
    if (t && t.id > beforeId && t.tier) { turn = t; break; }
    await wait(200);
  }
  await wait(400);
  return { turn, charsBefore, charsAfter: text().length };
}

/* ---------------------------------------------------------------- the shell */
await wait(2000);
if (process.env.BOOT_DEBUG) {
  console.log("  [ids]", [...doc.querySelectorAll("[id]")].map((e) => e.id).join(","));
  console.log("  [buttons]", [...doc.querySelectorAll("button")].map((b) => `${b.id || ""}:${(b.textContent || "").trim().slice(0, 18)}`).join(" | "));
  console.log("  [body]", text().replace(/\s+/g, " ").slice(0, 900));
}
const rootEl = doc.getElementById("root");
check("renderer mounted #root", Boolean(rootEl) && rootEl.children.length > 0, `${rootEl?.children.length ?? 0} nodes`);
check("composer present (#box / #send)", Boolean(doc.getElementById("box")) && Boolean(doc.getElementById("send")));
check("mode tabs rendered", has("Ket Code") && has("Ket Study") && has("Ket Talk"));
const seededTitles = ["Local vs cloud: read me first", "Fix the add() bug", "Add a preview note"];
check("session list shows seeded chats", seededTitles.every((n) => text().includes(n)), seededTitles.filter((n) => !text().includes(n)).join(", ") || `${seededTitles.length} listed`);
check("model picker lists both demo entries", has("Local Qwen4", "Coder (local proxy)"));
check("composer rail is live", has("Self only") && Boolean(doc.getElementById("perm")), doc.getElementById("state")?.textContent);

/* ---------------------------------------------------------------- turn 1: local tier */
const r1 = await send("list what files are in the folder");
const t1 = r1.turn;
check("turn 1 streamed assistant text into the DOM", text().includes("real tool loop"), `+${r1.charsAfter - r1.charsBefore} chars`);
check("turn 1 streamed a tool call", has("list_dir") || (t1?.tools || []).length > 0, JSON.stringify(t1?.tools || []));
check("turn 1 used the local tier", t1 && t1.tier === "local", JSON.stringify({ tier: t1?.tier, local: t1?.localCalls, cloud: t1?.cloudCalls }));
const lq1 = t1?.requests?.find((q) => q.local) || {};
const k1 = (lq1.keys || []).join("+");
check("local request carried llama.cpp-only sampling", /top_k|min_p|repetition_penalty/.test(k1), k1 || "(none)");

/* ---------------------------------------------------------------- turn 2: harness override */
const r2 = await send("use coder, list what files are in the folder");
const t2 = r2.turn;
check("turn 2 was a separate real turn", t2 && t2.id !== t1.id, `turn ${t2?.id}`);
check("turn 2 went to the cloud entry", t2 && t2.tier === "cloud", JSON.stringify({ tier: t2?.tier, local: t2?.localCalls, cloud: t2?.cloudCalls }));
check("harness: 'use coder' left the local engine idle", t2 && t2.localCalls === 0 && t2.cloudCalls > 0, t2?.verdict);
const cq2 = t2?.requests?.find((q) => !q.local) || {};
const k2 = (cq2.keys || []).join("+");
check("cloud request sent no llama.cpp sampling keys", !k2, k2 || "clean");
check("both turns rendered in the same thread", (text().match(/real tool loop/g) || []).length >= 2, `${(text().match(/real tool loop/g) || []).length} answers in the DOM`);

/* ---------------------------------------------------------------- settings -> models */
doc.getElementById("gear").click();
await wait(900);
// The panel has its own tabs; make sure we are looking at the Models one.
const modelsTab = [...doc.querySelectorAll("button")].find((b) => /^\s*(Models|AI layer)\s*$/i.test(b.textContent || ""));
if (modelsTab && !has("Saved models")) { modelsTab.click(); await wait(600); }
check("settings panel opened on Models", has("Saved models") && has("Role models"), modelsTab ? "via Models tab" : text().slice(0, 0));
check("Local / Cloud badges rendered from entry.local", has("Local") && has("Cloud"));
check("both demo endpoints are listed", has("Local Qwen4 (PolyStrata)") && has("Coder (local proxy)"), [String((t2?.requests || []).length)]);
const newBtn = [...doc.querySelectorAll("button")].find((b) => /\+ Model|New model/i.test(b.textContent || ""));
check("New model button present", Boolean(newBtn));
if (newBtn) {
  newBtn.click();
  await wait(600);
  check("dialog opened with the Runs-on classifier", has("Add a model") && has("Runs on"));
  const chip = [...doc.querySelectorAll("#chips button")].find((b) => /Local Qwen4/.test(b.textContent || ""));
  check("preset chips offered", Boolean(chip), [...doc.querySelectorAll("#chips button")].map((b) => b.textContent).join(" / "));
  chip?.click();
  await wait(400);
  const urlVal = doc.getElementById("f-url")?.value || "";
  const localEntry = (await (await fetch(`${base}/harness.json`)).json()).entries.find((e) => e.classifiedLocal);
  const localUrl = localEntry?.url || "";
  let sameHost = false;
  try { sameHost = new URL(urlVal).hostname === new URL(localUrl).hostname && new URL(urlVal).protocol === new URL(localUrl).protocol; } catch { sameHost = false; }
  // The port can legitimately differ: the demo falls back to an ephemeral one when a real
  // llama.cpp already owns :8080, while the app's preset is hard-coded to :8080.
  check("local preset URL targets the seeded local engine", sameHost && Boolean(urlVal),
    `${urlVal}${urlVal === localUrl ? " (exact match)" : ` vs seeded ${localUrl}${sameHost ? " — demo is on a fallback port because :8080 was busy" : ""}`}`);
  [...doc.querySelectorAll("button")].find((b) => /Cancel/i.test(b.textContent || ""))?.click();
  await wait(300);
}

/* ---------------------------------------------------------------- stream health */
const chatStreams = streams.filter((s) => s.url.includes("chat%3A") || s.url.includes("chat:"));
check("per-session SSE streams were opened", chatStreams.length >= 1, chatStreams.map((s) => `${s.url.split("topic=")[1]}=${s.frames.length}`).join(" "));
check("subscription streams all connected", streams.every((s) => s.frames.length >= 1), `${streams.length} streams`);

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
