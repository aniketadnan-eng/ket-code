"use strict";

// Native desktop control for Engine v2 (Windows): open apps, focus windows, type text,
// press keys, click, read on-screen text and take screenshots. Uses PowerShell + .NET
// (System.Windows.Forms / UIAutomation) so KetCode needs no extra native module.
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const PS1 = path.join(__dirname, "computer-use.ps1");

const ACTION_ALIASES = {
  open: "open_app",
  launch: "open_app",
  start: "open_app",
  list: "list_windows",
  windows: "list_windows",
  focus: "focus_window",
  activate: "focus_window",
  type: "type_text",
  write: "type_text",
  paste: "type_text",
  key: "press_key",
  press: "press_key",
  send_keys: "press_key",
  mouse: "click",
  capture: "screenshot",
  screen: "screenshot",
  read: "read_text",
  read_window: "read_text",
  get_text: "read_text",
  sleep: "wait",
};
const ACTIONS = new Set([
  "list_windows", "open_app", "focus_window", "type_text", "press_key", "click",
  "screenshot", "read_text", "wait",
]);

const KEY_TOKENS = {
  enter: "{ENTER}", return: "{ENTER}", tab: "{TAB}", esc: "{ESC}", escape: "{ESC}",
  backspace: "{BACKSPACE}", bs: "{BACKSPACE}", del: "{DELETE}", delete: "{DELETE}",
  insert: "{INSERT}", ins: "{INSERT}", up: "{UP}", down: "{DOWN}", left: "{LEFT}", right: "{RIGHT}",
  home: "{HOME}", end: "{END}", pageup: "{PGUP}", pgup: "{PGUP}", pagedown: "{PGDN}", pgdn: "{PGDN}",
  space: " ", printscreen: "{PRTSC}", apps: "{APPS}", help: "{HELP}", break: "{BREAK}",
};

function normalizeAction(action) {
  const raw = String(action ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  const mapped = ACTION_ALIASES[raw] || raw;
  return ACTIONS.has(mapped) ? mapped : null;
}

/** Translate "Ctrl+Shift+S", "Enter", "F5" or raw SendKeys "{ENTER}" into SendKeys syntax. */
function buildSendKeys(key) {
  const raw = String(key ?? "").trim();
  if (!raw) return "";
  // Already SendKeys syntax, e.g. "{ENTER}" or "^a" or "%{F4}".
  if (/^\{[A-Za-z0-9]+\}$/.test(raw)) return raw;
  if (/^[\^+%]/.test(raw) && raw.length <= 24) return raw;
  const parts = raw.split("+").map((p) => p.trim()).filter(Boolean);
  // Handle a literal plus key: "Ctrl++" splits to ["Ctrl"]; keep it simple.
  if (!parts.length) return "";
  const keyPart = parts.pop();
  let prefix = "";
  for (const mod of parts) {
    const m = mod.toLowerCase();
    if (m === "ctrl" || m === "control") prefix += "^";
    else if (m === "shift") prefix += "+";
    else if (m === "alt" || m === "option") prefix += "%";
  }
  const lower = keyPart.toLowerCase();
  let token;
  if (KEY_TOKENS[lower]) token = KEY_TOKENS[lower];
  else if (/^f([1-9]|1[0-2])$/i.test(keyPart)) token = `{${keyPart.toUpperCase()}}`;
  else if (keyPart.length === 1) token = /[+^%~(){}[\]]/.test(keyPart) ? `{${keyPart}}` : keyPart.toLowerCase();
  else token = `{${keyPart.toUpperCase()}}`;
  return prefix + token;
}

function cleanRequest(args = {}) {
  const action = normalizeAction(args.action);
  if (!action) {
    return { error: `Unknown computer action '${String(args.action ?? "")}'. Use one of: open_app, list_windows, focus_window, type_text, press_key, click, screenshot, read_text, wait.` };
  }
  const req = { action };
  const copyStr = (k) => { if (typeof args[k] === "string") req[k] = args[k]; };
  const copyInt = (k) => { const n = Number(args[k]); if (Number.isFinite(n)) req[k] = Math.round(n); };
  copyStr("app"); copyStr("window"); copyStr("text"); copyStr("path"); copyStr("button");
  copyInt("pid"); copyInt("x"); copyInt("y"); copyInt("clicks"); copyInt("ms"); copyInt("wait_ms");
  if (args.args !== undefined && args.args !== null) req.args = args.args;
  if (typeof args.select_all === "boolean") req.select_all = args.select_all;

  if (action === "open_app" && !req.app) return { error: "open_app needs 'app' (for example \"notepad\" or a full exe path)." };
  if (action === "type_text" && typeof args.text !== "string") return { error: "type_text needs 'text'." };
  if (action === "press_key") {
    const key = args.key ?? args.keys ?? args.sendkeys;
    if (!key) return { error: "press_key needs 'key' (for example \"Enter\" or \"Ctrl+A\")." };
    req.key = String(key);
    req.sendkeys = buildSendKeys(key);
    if (!req.sendkeys) return { error: `Could not understand key '${key}'.` };
  }
  if (action === "click") {
    if (!Number.isFinite(Number(args.x)) || !Number.isFinite(Number(args.y))) return { error: "click needs numeric x and y (screen pixels)." };
  }
  if (action === "type_text") req.text = String(args.text).slice(0, 20000);
  return { req };
}

function formatResult(parsed, req) {
  if (!parsed || typeof parsed !== "object") return { ok: false, error: "The desktop helper returned no result." };
  // A single window in JSON may arrive as an object; the model reads a list easier.
  if (req.action === "list_windows" && parsed.windows && !Array.isArray(parsed.windows)) parsed.windows = [parsed.windows];
  if (typeof parsed.text === "string" && parsed.text.length > 12000) parsed.text = `${parsed.text.slice(0, 12000)}\n...[truncated]`;
  return parsed;
}

/** Run one computer_use action. Never throws: returns { ok:false, error } on failure. */
function runComputerUse(args = {}, opts = {}) {
  const { req, error } = cleanRequest(args);
  if (error) return Promise.resolve({ ok: false, error });
  const tmp = path.join(os.tmpdir(), `ket-cu-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`);
  let done;
  try { fs.writeFileSync(tmp, JSON.stringify(req), "utf8"); } catch (e) { return Promise.resolve({ ok: false, error: `Could not write request: ${e.message}` }); }
  const timeout = Math.max(5000, Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 45000);
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", PS1, "-RequestFile", tmp],
      { timeout, windowsHide: true, maxBuffer: 6 * 1024 * 1024 },
      (err, stdout, stderr) => {
        try { fs.rmSync(tmp, { force: true }); } catch {}
        const text = String(stdout || "").trim();
        const line = text.split(/\r?\n/).filter((l) => l.trim().startsWith("{")).pop();
        if (line) {
          try { return resolve(formatResult(JSON.parse(line), req)); } catch { /* fall through */ }
        }
        if (err) return resolve({ ok: false, error: `Desktop helper failed: ${String(err.message || err).slice(0, 300)}${stderr ? ` | ${String(stderr).slice(0, 200)}` : ""}`, request: req.action });
        resolve({ ok: false, error: `Desktop helper gave no JSON. ${text.slice(0, 200)}` });
      }
    );
  });
}

module.exports = { runComputerUse, cleanRequest, buildSendKeys, normalizeAction };
