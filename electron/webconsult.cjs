// KetCode V5.14.1 — web consult: Ket drives a free web AI chat (Gemini, ChatGPT,
// Z.ai, DeepSeek, Copilot) in a hidden Electron window, posts the question, waits for the
// answer, and returns it as a tool result. Login sessions persist across restarts
// (persist:consult partition) — the user logs in once per service and Ket drives after.
//
// V5.14.1 reliability pass (all learned from live driving of the four sites):
//   - recipes carry a recipeVersion; a stored recipe with an older version is replaced by
//     the shipped one (stale selectors were the #1 cause of "did not answer" errors)
//   - the editor is WAITED FOR (poll up to 20 s) instead of a blind 1.2 s sleep — slow SPA
//     boots used to fail with "could not find the input box"
//   - typing is VERIFIED, with fallbacks (insertText -> execCommand -> value setter)
//   - the send is VERIFIED (editor cleared / URL changed); Enter is only pressed as a
//     fallback when the button click demonstrably did nothing
//   - CAPTCHAs are detected BEFORE and AFTER sending (Z.ai fires an Aliyun slider right
//     after the send click); a visible run pops the window and waits for the user
//   - answers from BOTH capture paths (selector and body-diff) go through cleanAnswer()
//     so UI chrome ("Show thinking", "Copy", footers) never reaches the chat
//
// Recipes (per-service selectors) live in data/webconsult.json so they can be tuned
// without rebuilding. The driver is injectable for unit tests.
const fs = require("node:fs");
const path = require("node:path");
const { readJson, writeJsonAtomic } = require("./util.cjs");
const { chatUrlFromPage, sameChatPage } = require("./chaturl.cjs"); // PATCH 22: one ChatGPT chat per Ket session

const RECIPE_VERSION = 3;

const DEFAULT_RECIPES = [
  {
    id: "gemini", name: "Gemini (web)", url: "https://gemini.google.com/app", recipeVersion: RECIPE_VERSION,
    editors: ["div.ql-editor[contenteditable=\"true\"]", "rich-textarea textarea", "#prompt-textarea", "textarea[aria-label]", "div[contenteditable=\"true\"]", "textarea"],
    responses: ["model-response .markdown", "model-response", "message-content", ".response-container-content", ".response-container .markdown"],
    responseExclude: ["[class*='thought']", "[data-test-id*='thought' i]", ".thinking"],
    sendButtons: ["button.send-button", "button[aria-label*=\"Send\" i]", "button[aria-label*=\"Run\" i]", "button:has(mat-icon[fonticon=\"send\"])", "button:has(svg)"],
    loginHints: ["a[href*=\"SignIn\"]", "a[href*=\"signin\"]", "a[href*=\"ServiceLogin\"]", "a[href*=\"accounts.google.com\"]", "button[data-test-id=\"sign-in-button\"]"],
    // V5.14.5: where an uploaded file's chip/preview shows up (upload verification)
    attachVerify: ["[data-test-id='file-chip']", "[class*='file-chip']", "[class*='attachment']", "[aria-label*='file' i]"],
  },
  {
    id: "chatgpt", name: "ChatGPT (web)", url: "https://chatgpt.com/", recipeVersion: RECIPE_VERSION,
    editors: ["#prompt-textarea", "div[contenteditable=\"true\"]#prompt-textarea", "textarea#prompt-textarea", "textarea[data-id]", "div[contenteditable=\"true\"]", "textarea"],
    // PATCH 12: new ChatGPT DOM has no article, no data-message-author-role and no .markdown; assistant-message is one element per answer; data-markdown-copy is per block and must not be used.
    responses: [
      "[data-markdown-text-style=\"assistant-message\"]",
      "[data-response-body]",
      "[data-message-author-role=\"assistant\"] [class*=\"markdown\"]",
      "[data-message-author-role=\"assistant\"] .markdown",
      "[data-message-author-role=\"assistant\"]",
      "[data-testid*=\"conversation-turn\"] [data-message-author-role=\"assistant\"]",
      ".agent-turn",
      "article .markdown",
      "article",
      ".markdown",
    ],
    responseExclude: [],
    sendButtons: ["[data-testid=\"send-button\"]", "button[data-testid=\"send-button\"]", "button[aria-label*=\"Send\" i]", "#composer-submit-button", "button[type=\"submit\"]"],
    loginHints: ["button[data-testid=\"login-button\"]", "a[data-testid=\"login-button\"]", "[data-testid=\"welcome-login-button\"]", "a[href*=\"/auth/login\"]", "button[data-testid=\"first-time-continue-button\"]"],
    attachVerify: ["[data-testid='attachment-chips']", "[data-testid*='attach']", "[class*='attachment']"],
  },
  {
    // live-verified 2026-11: the answer block is .chat-assistant.markdown-prose
    // (the old ".prose" / "message-content" selectors matched NOTHING on today's site)
    id: "zai", name: "Z.ai (web)", url: "https://chat.z.ai/", recipeVersion: RECIPE_VERSION,
    editors: ["textarea#chat-input", "textarea[placeholder*=\"Send a Message\" i]", "textarea", "div[contenteditable=\"true\"]"],
    responses: [".chat-assistant.markdown-prose", ".chat-assistant", ".markdown-prose.chat-user + * [class*=\"markdown\"]", "[class*=\"message-content\"]", "[class*=\"markdown-body\"]"],
    responseExclude: [],
    sendButtons: ["button[aria-label=\"Send Message\"]", "button[aria-label*=\"Send\" i]", "button[type=\"submit\"]", "#send-btn"],
    loginHints: ["button:where([class*=\"login\"])", "a[href*=\"login\"]"],
    loginTexts: ["Log in", "Sign in"], // both sit in the top bar while signed out (guest chat is still possible)
    attachVerify: ["[class*='file-chip']", "[class*='attach']", "[class*='upload']"],
  },
  {
    id: "copilot", name: "Edge Copilot AI mode", url: "https://copilot.microsoft.com/?ref=ket", recipeVersion: RECIPE_VERSION,
    editors: ['textarea#userInput', 'textarea[data-id="userInput"]', 'textarea[placeholder*="Ask me"]', 'textarea', 'div[contenteditable="true"]'],
    responses: ['[data-content="ai-message"]', '[class*="direct-response"]', 'div[data-testid="conversation-response"]', '[class*="response-message"]'],
    responseExclude: [],
    sendButtons: ['button[aria-label*="Submit"]', 'button[type="submit"]', 'button[aria-label*="Send"]', '#composeBtn'],
    loginHints: ['button[data-testid="sign-in-link"]', 'a[data-testid="sign-in-link"]'],
    attachVerify: ["[class*='attachment']", "[class*='file']"],
  },
  {
    id: "deepseek", name: "DeepSeek (web)", url: "https://chat.deepseek.com/", recipeVersion: RECIPE_VERSION,
    editors: ["textarea#chat-input", "textarea", "div[contenteditable=\"true\"]"],
    responses: [".ds-markdown--block", "[class*=\"ds-markdown\"]", "[class*=\"message-content\"]", "[class*=\"markdown\"]"],
    responseExclude: [],
    sendButtons: ["div[role=\"button\"][aria-label*=\"Send\" i]", "button[aria-label*=\"Send\" i]", "button[type=\"submit\"]", "div[role=\"button\"][class*=\"send\" i]"],
    loginHints: ["a[href*=\"login\"]", "[class*=\"login-button\"]", "div[class*=\"login\"]"],
    loginTexts: ["Sign in to DeepSeek"],
    attachVerify: ["[class*='file']", "[class*='attach']", "[class*='upload']"],
  },
];

// ---- V5.14.5: REAL file uploads into the web chats ----------------------------------------
// A web chat is driven the way a person drives it: the file goes in first (as a REAL
// upload), then the question is typed. Three routes are attempted in order, each one
// VERIFIED by the attachment chip/preview showing up before the next is tried:
//   A. the hidden <input type=file> most composers keep in the DOM (files set through a
//      DataTransfer + a change event — exactly what a real click produces)
//   B. a synthetic drag-and-drop on the composer (DragEvents carrying the File)
//   C. a paste ClipboardEvent (images only — that is what a screenshot paste does)
// A file a chat refuses to take is NOT an error: it lands in `attachFailed` and the ask
// continues as text — the caller decides what that means (self_review falls back to the
// inlined sources; chat attachments also carry an extracted PDF text excerpt).
const MAX_ATTACH_FILES = 3;
const MAX_ATTACH_BYTES = 6 * 1024 * 1024;   // per file, decoded
const MAX_MEDIA_ITEMS = 4;

/** Decodes the byte size of a base64 string without materialising the buffer. */
function b64Bytes(b64) {
  const s = String(b64 ?? "").replace(/[^A-Za-z0-9+/=]/g, "");
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return Math.floor((s.length * 3) / 4) - pad;
}

/** Caps and cleans caller-provided attachments. Oversized/empty files land in failed. */
function normalizeAttachments(attachments) {
  const list = (Array.isArray(attachments) ? attachments : []).filter(Boolean).slice(0, MAX_ATTACH_FILES);
  const files = [];
  const failed = [];
  for (const a of list) {
    const name = String(a?.name ?? "file").slice(0, 80);
    if (!b64Bytes(a?.b64) || b64Bytes(a?.b64) > MAX_ATTACH_BYTES) { failed.push({ name, error: "too big or empty for a web upload" }); continue; }
    files.push({ name, mime: String(a?.mime ?? "application/octet-stream").slice(0, 80), b64: String(a.b64) });
  }
  return { files, failed };
}

/** The page-side half of a file (bytes decoded in-page, exactly like a real upload). */
const fileBytesJs = (a) => `
      const bin = atob(${JSON.stringify(a.b64)});
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], ${JSON.stringify(a.name)}, { type: ${JSON.stringify(a.mime)} });`;

/** Route A: the composer's own (usually hidden) file input. */
function uploadViaInputJs(a) {
  return askJs(`(async () => {
    try {${fileBytesJs(a)}
      const inputs = Array.from(document.querySelectorAll('input[type=file]'));
      if (!inputs.length) return { ok: false, error: 'no-file-input' };
      const ext = '.' + (${JSON.stringify(a.name)}.split('.').pop() || '').toLowerCase();
      const mime = ${JSON.stringify(a.mime)};
      const takesIt = (inp) => {
        const acc = (inp.getAttribute('accept') || '').toLowerCase();
        if (!acc) return true;
        return acc.split(',').some((x) => { const t = x.trim(); return !t || t === mime || t === ext || (t.endsWith('/*') && mime.startsWith(t.slice(0, -1))); });
      };
      let target = null;
      for (const inp of inputs) if (takesIt(inp)) target = inp;   // last match wins: composer inputs mount last
      if (!target) target = inputs[inputs.length - 1];             // one last try — an accept list is only a hint
      const dt = new DataTransfer();
      dt.items.add(file);
      target.files = dt.files;
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, via: 'file-input' };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  })()`);
}

/** Route B: drag-and-drop the file onto the composer. */
function uploadViaDropJs(a, svc) {
  return askJs(`(async () => {
    try {${fileBytesJs(a)}
      const sels = ${JSON.stringify([...(svc?.editors ?? []), "form", "[class*='composer' i]", "[class*='input-area' i]", "[class*='chat-input' i]"])};
      const targets = [];
      for (const sel of sels) { try { for (const el of document.querySelectorAll(sel)) if (el.offsetParent !== null) targets.push(el); } catch (e) { /* bad selector */ } }
      targets.push(document.body);
      const dt = new DataTransfer();
      dt.items.add(file);
      let dropped = false;
      for (const el of targets) {
        try {
          for (const type of ['dragenter', 'dragover']) el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
          el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
          dropped = true;
        } catch (e) { /* keep trying the next target */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      return dropped ? { ok: true, via: 'drop' } : { ok: false, error: 'drop-dispatch-failed' };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  })()`);
}

/** Route C: a paste event carrying the file (screenshots). Images only. */
function uploadViaPasteJs(a, svc) {
  return askJs(`(async () => {
    try {${fileBytesJs(a)}
      const sels = ${JSON.stringify(svc?.editors ?? [])};
      let el = null;
      for (const sel of sels) { try { el = document.querySelector(sel); } catch (e) { el = null; } if (el && el.offsetParent !== null) break; el = null; }
      if (!el) return { ok: false, error: 'no-editor' };
      el.focus();
      const dt = new DataTransfer();
      dt.items.add(file);
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      return { ok: true, via: 'paste' };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  })()`);
}

/** attachChipProbe: did the chat actually TAKE the file? (chip selector, file-name text,
 *  or a fresh preview image near the composer). An upload-in-progress state keeps the
 *  poll patient — big files legitimately take a while. */
function attachChipProbeJs(svc, wantedNames) {
  return askJs(`(async () => {
    try {
      const sels = ${JSON.stringify(svc?.attachVerify ?? [])};
      for (const sel of sels) { const el = document.querySelector(sel); if (el && el.offsetParent !== null) return { ok: true, via: sel }; }
      const body = document.body ? document.body.innerText : '';
      const wanted = ${JSON.stringify(wantedNames)};
      const hit = wanted.find((n) => body.includes(n) || body.includes(String(n).replace(/\\.[^.]+$/, '')));
      if (hit) return { ok: true, via: 'name:' + hit };
      if (/uploading|getting file details|processing file|analy[sz]ing file|upload in progress|file is being uploade/i.test(body)) return { ok: false, uploading: true };
      const nearComposer = Array.from(document.querySelectorAll('img')).filter((im) => {
        const w = im.naturalWidth || im.width || 0;
        if (w < 60) return false;
        try {
          const cls = String(im.className || '') + ' ' + String((im.closest('[class]') || {}).className || '');
          return /attach|chip|preview|upload|composer|file/i.test(cls);
        } catch (e) { return false; }
      });
      if (nearComposer.length) return { ok: true, via: 'composer-thumb' };
      return { ok: false };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  })()`);
}

/** webMediaProbe: images and download links inside the NEW answer block — the files the
 *  web AI sends BACK (an edited picture, a generated file). Canvas→base64 for images
 *  (with a fetch fallback for cross-origin ones), fetch→base64 for links. */
function webMediaProbeJs(svc) {
  return askJs(`(async () => {
    try {
      const sels = ${JSON.stringify(svc?.responses ?? [])};
      let block = null;
      for (const sel of sels) { const all = document.querySelectorAll(sel); if (all.length) { block = all[all.length - 1]; break; } }
      if (!block) return { items: [] };
      const out = [];
      const seen = new Set();
      const readAsB64 = (blob) => new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || null); fr.onerror = () => res(null); fr.readAsDataURL(blob); });
      for (const img of block.querySelectorAll('img')) {
        const w = img.naturalWidth || img.width || 0;
        if (w < 80) continue;                                  // icons and avatars
        const src = img.currentSrc || img.src || '';
        if (!src || src.startsWith('data:image/svg')) continue;
        if (seen.has(src)) continue;
        seen.add(src);
        let b64 = null;
        try {
          if (img.decode) await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth || img.width;
          canvas.height = img.naturalHeight || img.height;
          canvas.getContext('2d').drawImage(img, 0, 0);
          b64 = canvas.toDataURL('image/png').split(',')[1] || null;
        } catch (e) { b64 = null; }                             // cross-origin canvas — try fetch
        if (!b64 && /^(https?:|blob:)/.test(src)) { try { const rr = await fetch(src); if (rr.ok) b64 = await readAsB64(await rr.blob()); } catch (e) { b64 = null; } }
        if (b64) out.push({ kind: 'image', name: 'web-image-' + (out.length + 1) + '.png', mime: 'image/png', b64 });
        if (out.length >= ${MAX_MEDIA_ITEMS}) break;
      }
      if (out.length < ${MAX_MEDIA_ITEMS}) {
        for (const a of block.querySelectorAll('a[href^="blob:"], a[download], a[href*="/files/"], a[href*="attachment"]')) {
          const href = a.href || '';
          if (!href || seen.has(href)) continue;
          seen.add(href);
          try {
            const rr = await fetch(href);
            if (!rr.ok) continue;
            const b64 = await readAsB64(await rr.blob());
            if (!b64) continue;
            out.push({ kind: 'file', name: (a.download || a.textContent || 'web-file').toString().trim().slice(0, 60) || 'web-file', mime: (rr.headers.get('content-type') || 'application/octet-stream').split(';')[0], b64 });
          } catch (e) { /* best effort */ }
          if (out.length >= ${MAX_MEDIA_ITEMS}) break;
        }
      }
      return { items: out };
    } catch (e) { return { items: [] } }
  })()`);
}

// ---- captcha / login detection (shared page scripts) -----------------------------
const CAPTCHA_MARKERS = [
  "verify you are human", "are you a robot", "captcha", "unusual traffic", "unusual activity",
  "blocked", "access denied", "cf-turnstile", "g-recaptcha", "h-captcha", "data-sitekey", "challenge-platform",
  "drag the slider", "slide to complete", "complete the puzzle", "security verification", "security check",
  "geetest", "aliyun", "press & hold", "hold to confirm", "verify it's you",
];
const CAPTCHA_EL = [
  "iframe[src*='recaptcha']", "iframe[src*='turnstile']", "iframe[src*='hcaptcha']",
  "iframe[src*='geetest']", "iframe[src*='aliyun']", "[class*='captcha']", "[id*='captcha']", "[id*='Captcha']", "[class*='challenge']",
];
// After the send, only ELEMENT hits count (a chat answer that merely mentions the word
// "captcha" must never be mistaken for a challenge).
const captchaProbeJs = `(async () => {
  const elSels = ${JSON.stringify(CAPTCHA_EL)};
  for (const sel of elSels) { const el = document.querySelector(sel); if (el && el.offsetParent !== null) return { hit: sel }; }
  return null;
})()`;
const captchaPreJs = `(async () => {
  const elSels = ${JSON.stringify(CAPTCHA_EL)};
  for (const sel of elSels) { const el = document.querySelector(sel); if (el && el.offsetParent !== null) return { hit: sel }; }
  const low = document.body ? document.body.innerText.toLowerCase() : "";
  for (const m of ${JSON.stringify(CAPTCHA_MARKERS)}) if (low.includes(m)) return { hit: m };
  return null;
})()`;

const askJs = (expr) => `(async () => { try { return JSON.stringify(await (async () => ${expr})()); } catch (e) { return JSON.stringify({ error: String(e && e.message || e) }); } })()`;
const parseJs = (r, dflt = null) => { try { return JSON.parse(r) ?? dflt; } catch { return dflt; } };

// ---- answer clean-up ---------------------------------------------------------------
// Exact lines that are pure UI chrome (bare button labels / footers). An answer line must
// match EXACTLY (case-insensitive, trimmed) — a real sentence containing one of these words
// is never touched. Lines inside fenced code blocks are never touched either.
const NOISE_LINES = new Set(["new chat", "files", "file", "share", "sign in", "sign into", "sign up", "log in", "login", "connect im", "generated by ai", "for reference only", "generated by ai. for reference only.", "generated by ai, for reference only.", "generated by ai. for reference only", "generated by ai, for reference only", "tech blog", "contact us", "terms of service", "privacy policy", "and", "copy", "copy code", "refresh", "edit", "retry", "regenerate", "download", "report", "hosted by", "powered by", "send a message", "thought process", "show thinking", "hide thinking", "show thoughts", "hide thoughts", "show more", "show less", "queued", "generating", "loading", "done", "close", "listen", "read aloud", "share response", "good response", "bad response", "thumbs up", "thumbs down", "you", "gemini can make mistakes", "so double-check its responses", "verified by gemini", "responses are generated by ai"]);
const NOISE_PATTERNS = [/^thought (for|about) [^.!?]{0,60}$/i, /^GLM-[\d.]/, /^\d+(\.\d+)?\s*(s|sec|secs|seconds)$/i, /^(\d+[,\s]+)+\d+$/, /^(·|•|—|–|-)\s*$/, /^[\w .-]{0,30}\s*(\|)\s*[\w .-]{0,30}$/];
// V5.14.18: bare UI words the whole-page diff fallback used to leak into answers
// ("Conversation with Gemini", "Auto", ChatGPT's sidebar items, model-picker labels).
// Exact-line match only — a real sentence containing these words is never touched.
for (const w of ["conversation with gemini", "you said", "auto", "chat", "gemini said", "chatgpt said", "free", "upgrade", "recents", "no projects", "new project", "projects", "explore gpts", "explore gems", "gems", "library", "sora", "codex", "thinking", "temporary chat", "search the web", "study mode", "canvas", "deep research", "image", "video", "about gemini", "help & support", "settings", "what can i help with", "message chatgpt", "ask anything", "gemini is ai and can make mistakes", "gemini is ai and can make mistakes so double-check its responses", "so double-check its responses."]) NOISE_LINES.add(w);
// "the model said:" markers — everything BEFORE the last marker (page header, sidebar,
// the prompt echo) is chrome; the real answer starts after it.
const SAID_MARKER = /(^|\n)[ \t]*(gemini|chatgpt|glm|deepseek|copilot)[ \t]*(said|says|replied|responded)[ \t]*(?:[:：][ \t]*|(?=\n|$))/i;

/** V5.14.18: extracts the real answer from a captured blob (whole-page diff or raw
 *  element text): takes the text after the LAST "X said:" marker when present, then
 *  runs the normal echo/noise clean-up. Returns "" when nothing but chrome survived.
 *  Pure + exported for tests. */
function extractAnswerCore(text, question) {
  let t = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!t.trim()) return "";
  const marks = [...String(t).matchAll(new RegExp(SAID_MARKER.source, "gi"))];
  if (marks.length) {
    const last = marks[marks.length - 1];
    const after = t.slice(last.index + last[0].length).trim();
    if (after) t = after;
  }
  const cleaned = cleanAnswer(t, question);
  return cleaned.trim().length > 1 ? cleaned : "";
}

// V5.14.19: whole-page-diff fallback. Cuts everything up to and including the LAST
// occurrence of the prompt's last non-empty line (page header, sidebar, prompt echo),
// drops exact chrome lines, then runs the marker/noise extraction. "" = nothing yet.
const DIFF_CHROME_LINES = new Set(["thinking", "auto", "conversation with gemini", "you said", "gemini said", "chatgpt said:", "chatgpt said"]);
function extractFromDiff(diff, question) {
  let t = String(diff ?? "").replace(/\r\n?/g, "\n");
  if (!t.trim()) return "";
  const lastLine = String(question ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";
  const cut = lastLine.length > 8 ? lastLine.slice(0, 40) : "";
  if (cut) {
    const i = t.lastIndexOf(cut);
    if (i !== -1) {
      const nl = t.indexOf("\n", i + cut.length);
      t = nl === -1 ? "" : t.slice(nl + 1);
    }
  }
  t = t.split("\n").map((l) => l.trim())
    .filter((l) => !DIFF_CHROME_LINES.has(l.toLowerCase()) && !/can make mistakes/i.test(l))
    .join("\n").trim();
  return t ? extractAnswerCore(t, question) : "";
}

// PATCH 15 - fence code boxes (restored); used by the page script too
function fenceCodeBlocks(full, blocks) {
  const FENCE = String.fromCharCode(96).repeat(3);
  const NL = String.fromCharCode(10);
  let text = String(full || "");
  let from = 0;
  for (const b of (blocks || [])) {
    const body = String((b && b.body) || "").trimEnd();
    if (!body.trim()) continue;
    const whole = String((b && b.whole) || "").trimEnd();
    const header = String((b && b.header) || "");
    let at = -1;
    let len = 0;
    if (whole) {
      at = text.indexOf(whole, from);
      len = whole.length;
    }
    if (at < 0) {
      at = text.indexOf(body, from);
      len = body.length;
    }
    if (at < 0) continue;
    let lang = header.split(NL)[0].trim().toLowerCase();
    if (!/^[a-z0-9+#.-]{1,20}$/.test(lang)) lang = "";
    const kept = [];
    let run = 0;
    for (const line of body.split(NL)) {
      if (line.trim() === "") { run++; continue; }
      for (let k = 0; k < Math.ceil(run / 2); k++) kept.push("");
      run = 0;
      kept.push(line);
    }
    const rep = FENCE + lang + NL + kept.join(NL) + NL + FENCE;
    text = text.slice(0, at) + rep + text.slice(at + len);
    from = at + rep.length;
  }
  return text;
}
const FENCE_FN_SRC = fenceCodeBlocks.toString();

function domToMarkdown(root, onCode) {
  const TICK = String.fromCharCode(96);
  const NL = String.fromCharCode(10);
  const SKIP = ["BUTTON", "SVG", "SCRIPT", "STYLE"];
  const tagOf = function (n) { return String((n && n.tagName) || "").toUpperCase(); };
  const isEl = function (n) { return !!n && n.nodeType === 1; };
  const kids = function (n) { return Array.prototype.slice.call((n && n.childNodes) || []); };
  const isCode = function (n) { return isEl(n) && typeof n.getAttribute === "function" && n.getAttribute("data-code-block") === "true"; };
  // PATCH 25 - KaTeX: pull the clean LaTeX out of the annotation and never walk the
  // katex-mathml / katex-html children (their text is the garbled soup the user saw).
  const classTokens = function (n) { return String((n && typeof n.getAttribute === "function" && n.getAttribute("class")) || "").split(" "); };
  const findTexAnnot = function (n) {
    for (const c of kids(n)) {
      if (!isEl(c)) continue;
      if (tagOf(c) === "ANNOTATION" && typeof c.getAttribute === "function" && c.getAttribute("encoding") === "application/x-tex") return String(c.textContent || "");
      const r = findTexAnnot(c);
      if (r !== null) return r;
    }
    return null;
  };
  const isDisplayMath = function (n) {
    // display = block on the math element OR an ancestor with class katex-display
    const found = (function scan(node) {
      for (const c of kids(node)) {
        if (!isEl(c)) continue;
        if (tagOf(c) === "MATH" && typeof c.getAttribute === "function" && c.getAttribute("display") === "block") return true;
        if (scan(c)) return true;
      }
      return false;
    })(n);
    if (found) return true;
    let p = n && n.parentNode;
    while (p) { if (classTokens(p).indexOf("katex-display") >= 0) return true; p = p.parentNode; }
    return false;
  };
  const katexOut = function (c) {
    const tex = findTexAnnot(c);
    if (!tex || !tex.trim()) return null;
    const tt = tex.trim();
    if (isDisplayMath(c)) return NL + TICK.repeat(3) + "math" + NL + tt + NL + TICK.repeat(3) + NL;
    return "$" + tt + "$";
  };
  const plain = function (n) {
    if (!n) return "";
    if (n.nodeType === 3) return String(n.textContent || "");
    if (!isEl(n) || SKIP.indexOf(tagOf(n)) >= 0) return "";
    return kids(n).map(function (c) { return plain(c); }).join("");
  };
  const wrap = function (mark, s) {
    const t = s.trim();
    if (!t) return s;
    const i = s.indexOf(t);
    return s.slice(0, i) + mark + t + mark + s.slice(i + t.length);
  };
  const inline = function (n) {
    let out = "";
    for (const c of kids(n)) {
      if (!isEl(c)) { out += plain(c); continue; }
      const t = tagOf(c);
      if (SKIP.indexOf(t) >= 0) continue;
      // PATCH 25: exact class token "katex" (so katex-html / katex-mathml / katex-display never match)
      if (classTokens(c).indexOf("katex") >= 0) { const m = katexOut(c); if (m !== null) { out += m; continue; } }
      if (t === "BR") { out += NL; continue; }
      if (t === "STRONG" || t === "B") out += wrap("**", inline(c));
      else if (t === "EM" || t === "I") out += wrap("*", inline(c));
      else if (t === "CODE") { const p = plain(c); out += p ? TICK + p + TICK : ""; }
      else out += inline(c);
    }
    return out;
  };
  const list = function (el, depth) {
    const ordered = tagOf(el) === "OL";
    const pad = "  ".repeat(depth);
    const out = [];
    let n = 0;
    for (const li of kids(el)) {
      if (tagOf(li) !== "LI") continue;
      n++;
      const rest = [];
      const flat = { childNodes: [] };
      for (const c of kids(li)) {
        const t = tagOf(c);
        if (t === "OL" || t === "UL") rest.push(list(c, depth + 1));
        else if (isCode(c)) rest.push(onCode(c));
        else flat.childNodes.push(c);
      }
      const head = pad + (ordered ? String(n) + ". " : "- ") + inline(flat).trim();
      out.push(rest.length ? head + NL + rest.join(NL) : head);
    }
    return out.join(NL);
  };
  const rowsOf = function (n, acc) {
    for (const c of kids(n)) {
      if (!isEl(c)) continue;
      if (tagOf(c) === "TR") acc.push(c); else rowsOf(c, acc);
    }
    return acc;
  };
  const table = function (el) {
    const lines = [];
    rowsOf(el, []).forEach(function (tr, i) {
      const cells = kids(tr)
        .filter(function (c) { return tagOf(c) === "TH" || tagOf(c) === "TD"; })
        .map(function (c) { return inline(c).trim().split("|").join("/").split(NL).join(" "); });
      if (!cells.length) return;
      lines.push("| " + cells.join(" | ") + " |");
      if (i === 0) lines.push("| " + cells.map(function () { return "---"; }).join(" | ") + " |");
    });
    return lines.join(NL);
  };
  const blocks = function (node) {
    const out = [];
    let buf = "";
    const flush = function () { if (buf.trim()) out.push(buf.trim()); buf = ""; };
    for (const c of kids(node)) {
      if (!isEl(c)) { buf += plain(c); continue; }
      const t = tagOf(c);
      if (SKIP.indexOf(t) >= 0) continue;
      if (t === "BR") { buf += NL; continue; }
      if (isCode(c)) { flush(); out.push(onCode(c)); continue; }
      if (t.length === 2 && t.charAt(0) === "H" && "123456".indexOf(t.charAt(1)) >= 0) {
        flush();
        out.push("#".repeat(Number(t.charAt(1))) + " " + inline(c).trim());
        continue;
      }
      if (t === "OL" || t === "UL") { flush(); out.push(list(c, 0)); continue; }
      if (t === "TABLE") { flush(); out.push(table(c)); continue; }
      if (t === "P") { flush(); out.push(inline(c)); continue; }
      if (t === "DIV" || t === "SECTION" || t === "ARTICLE" || t === "BLOCKQUOTE") {
        flush();
        blocks(c).forEach(function (b) { out.push(b); });
        continue;
      }
      buf += inline({ childNodes: [c] });
    }
    flush();
    return out;
  };
  return blocks(root)
    .map(function (s) { return s.trim(); })
    .filter(function (s) { return s.length > 0; })
    .join(NL + NL);
}
const DOMMD_FN_SRC = domToMarkdown.toString();

/** Strips UI chrome from a captured answer. NEVER rewrites text inside code fences. */
function cleanAnswer(text, question) {
  let t = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!t.trim()) return t;
  if (!t.includes("```")) {
    const echo = String(question ?? "").trim();
    if (echo) {
      if (t.includes(echo)) t = t.split(echo).join("\n");
      else {
        const head = echo.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 2).join("\n");
        if (head && head.length > 24 && t.includes(head)) t = t.split(head).join("\n");
      }
    }
    const lines = t.split("\n").map((l) => l.trim());
    t = lines
      .filter((l) => !NOISE_LINES.has(l.toLowerCase()))
      .filter((l) => !NOISE_PATTERNS.some((re) => re.test(l)))
      .join("\n");
  }
  return t.replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n+$/, "");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Loads a URL with a hard timeout: a site that trickles bytes forever used to hang
 *  loadURL (and with it the whole turn + the busy flag — every later consult returned
 *  "A consult is already running" forever: the "suddenly stops" hang). */
let KET_LOG_FILE = null; // V5.14.15 send trace (set by the first ketLog call)

// V5.14.21 COPY-READ: the web POOL can run several WebConsult instances, and all of
// them borrow the ONE process clipboard. This mutex serializes copy-read rounds so
// two concurrent consults can never read each other's sentinel.
let CLIP_CHAIN = Promise.resolve();
function withClipboardLock(fn) {
  const run = CLIP_CHAIN.then(fn, fn);
  CLIP_CHAIN = run.then(() => {}, () => {});
  return run;
}
function ketTrace(msg) { try { if (KET_LOG_FILE) require("fs").appendFileSync(KET_LOG_FILE, new Date().toISOString().slice(11, 23) + " " + msg + "\n", "utf8"); } catch { /* logging never breaks a send */ } }
function loadWithTimeout(win, url, timeoutMs = 45000) {
  try { ketTrace("RELOAD " + url + " from " + String(new Error().stack).split("\n").slice(2, 4).map((s) => s.trim().replace(/^at /, "").slice(-90)).join(" <- ")); } catch { /* ignore */ }
  return new Promise(async (resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`page load timed out after ${Math.round(timeoutMs / 1000)} s (${url})`)), timeoutMs);
    try {
      await win.loadURL(url);
      clearTimeout(t);
      resolve(true);
    } catch (e) {
      clearTimeout(t);
      reject(e);
    }
  });
}

/** Wraps a promise with a hard deadline. The ask() body can never hang forever. */
function withDeadline(promise, ms, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} s`)), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** V5.14.3 retest fix: the whole-ask hard deadline. A VISIBLE consult can consume BOTH
 *  human waits in full (a login wall first, then a CAPTCHA after the send) — the old
 *  arithmetic added only max(login, captcha), so a user who hit both walls was cut off
 *  mid-solve. An INVISIBLE consult never waits on a wall (it returns at once), so its
 *  budget stays tight. V5.14.5: attachMs budgets the REAL file uploads (chips first,
 *  then the question — uploads legitimately take time). */
function consultDeadline({ timeoutMs = 120000, loginWaitMs = 240000, editorWaitMs = 15000, overheadMs = 30000, captchaWaitMs = 900000, visible = false, attachMs = 0 } = {}) {
  return timeoutMs + editorWaitMs + overheadMs + (visible ? loginWaitMs + captchaWaitMs : 0) + (attachMs || 0);
}

/** V5.14.5: the upload budget for a set of attachments (patient — big files are normal). */
function attachBudgetMs(attachments) {
  const n = (Array.isArray(attachments) ? attachments : []).length;
  return n ? Math.min(360000, 60000 + n * 45000) : 0;
}

// PATCH 34 - the streaming rule: emit when the cleaned text changed (replace semantics;
// no starts-with requirement, so a fence that changes the prefix still streams).
// Pure + exported for tests.
function streamShouldEmit(prevText, nextText) {
  return typeof nextText === "string" && nextText.length > 1 && nextText !== prevText;
}

// PATCH 33 - a reply that repeats the previous answer in the same chat is stale (the new reply had no text); never return it as new
function isStaleAnswer(answer, baseLast, lastReturned) {
  const norm = (x) => String(x == null ? "" : x).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (typeof answer !== "string") return false;
  const a = norm(answer);
  if (a.length < 40) return false;
  const b = typeof baseLast === "string" ? norm(baseLast) : "";
  if (b.length >= 40 && a.startsWith(b)) return true;
  const l = typeof lastReturned === "string" ? norm(lastReturned) : "";
  if (l.length >= 40 && l === a) return true;
  return false;
}

/** True when a captured answer is mostly the question itself: high token overlap with
 *  the prompt and almost no new words. Pure + exported for tests. */
function isQuestionEcho(answer, question) {
  const aRaw = String(answer ?? "").trim();
  const qRaw = String(question ?? "").trim();
  if (!aRaw || !qRaw) return false;
  const tokenize = (x) => String(x).toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const a = tokenize(aRaw);
  const q = tokenize(qRaw);
  if (a.length < 4 || q.length < 4) return false;
  const left = new Map();
  for (const w of q) left.set(w, (left.get(w) ?? 0) + 1);
  let covered = 0;
  for (const w of a) {
    const n = left.get(w) ?? 0;
    if (n > 0) { covered += 1; left.set(w, n - 1); }
  }
  const coverage = covered / a.length;
  const newTokens = a.length - covered;
  const maxNew = Math.max(1, Math.floor(a.length * 0.12));
  const notMuchLonger = a.length <= q.length * 1.6 + 3;
  // A real answer may reuse question words in a different order or form; an echo keeps
  // the question's word sequence, optionally with a little chrome before or after it.
  const repeatsQuestion = a.join(" ").includes(q.join(" "));
  return repeatsQuestion && coverage >= 0.8 && newTokens <= maxNew && notMuchLonger;
}

// PATCH 27 - ChatGPT attachment chip counter and file-input selector.
function countAttachChips(labels, name) {
  if (!Array.isArray(labels) || typeof name !== "string" || !name) {
    return { count: 0, state: "missing" };
  }
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  let count = 0;
  for (let i = 0; i < labels.length; i++) {
    const lbl = labels[i];
    if (typeof lbl !== "string" || !lbl.startsWith("Remove ")) continue;
    const rest = lbl.slice(7);
    if (!rest) continue;
    if (
      rest === name ||
      (stem && rest.startsWith(stem + "(")) ||
      (rest.length >= 20 && name.startsWith(rest)) ||
      (rest.endsWith("...") && rest.length > 6 && name.startsWith(rest.slice(0, -3)))
    ) {
      count++;
    }
  }
  const state = count === 1 ? "ok" : count === 0 ? "missing" : "duplicate";
  return { count, state };
}

function pickAttachInput(inputs) {
  if (!Array.isArray(inputs) || inputs.length === 0) return -1;
  for (let i = 0; i < inputs.length; i++) {
    const inp = inputs[i];
    if (inp && inp.ariaLabel === "Attach files") return i;
  }
  for (let i = inputs.length - 1; i >= 0; i--) {
    const inp = inputs[i];
    if (inp && String(inp.accept == null ? "" : inp.accept).trim() === "") return i;
  }
  return inputs.length - 1;
}

class WebConsult {
  /**
   * dataDir: recipes file + settings. deps (injectable for tests):
   *   makeWindow() -> { webContents-like: { loadURL, executeJavaScript, insertText, sendInputEvent, focus, getURL } }
   */
  constructor(dataDir, { makeWindow, clipboard } = {}) {
    this.recipesFile = path.join(dataDir, "webconsult.json");
    this.data = readJson(this.recipesFile, null);
    if (!this.data || !Array.isArray(this.data.services)) {
      this.data = { services: DEFAULT_RECIPES };
      try { writeJsonAtomic(this.recipesFile, this.data); } catch { /* read-only profile */ }
    } else {
      // merge shipped services into an existing recipes file. A stored recipe with an
      // OLDER recipeVersion is replaced by the shipped one (the site changed its DOM);
      // services the user removed stay removed.
      let changed = false;
      for (const d of DEFAULT_RECIPES) {
        const i = this.data.services.findIndex((s) => s.id === d.id);
        if (i === -1) { this.data.services.push(d); changed = true; continue; }
        const s = this.data.services[i];
        if ((s.recipeVersion ?? 1) < (d.recipeVersion ?? 1)) { this.data.services[i] = d; changed = true; }
      }
      if (changed) { try { writeJsonAtomic(this.recipesFile, this.data); } catch { /* best effort */ } }
    }
    this.makeWindow = makeWindow ?? null;   // main wires this to a hidden Electron window
    this.clipboardOverride = clipboard ?? null; // V5.14.21 COPY-READ: injectable for tests (default: electron.clipboard)
    this.lastCopyMethod = null; // PATCH 9: the COPY-READ method that worked last time is tried first next time
    this.win = null;
    this.busy = false;
    this.cancelled = false;
    this.lastConsultAt = 0;
    this.minGapMs = 4000; // anti-ban: small gap between consults (bursty requests look botty)
  }
  list() { return this.data.services.map(({ id, name, url }) => ({ id, name, url })); }
  setBusy(v) { this.busy = v; }
  cancel() { this.cancelled = true; try { if (this.win && typeof this.win.close === "function") this.win.close(); } catch { /* ignore */ } this.win = null; this.busy = false; }
  isCancelled() { return !!this.cancelled; }

  /** V5.14.21 COPY-READ: the clipboard is injectable for tests; default = the main-process electron.clipboard. */
  getClipboard() {
    if (this.clipboardOverride) return this.clipboardOverride;
    try { return require("electron").clipboard; } catch { return null; }
  }

  // V5.14.21 COPY-READ (Gemini only): get the EXACT answer by clicking Gemini's own
  // "Copy" button in the LAST model-response and reading the MAIN-process clipboard.
  // Four click methods in order (in-page click -> permissions + click -> CDP debugger
  // mouse events with focus emulation -> real input events after focusing the window);
  // each gets 2 s of clipboard polling, first success wins. The user's clipboard is
  // saved before and restored in a finally, always. The copied text is returned
  // UNMODIFIED — no cleanAnswer, no extractAnswerCore, no maxAnswerChars truncation.
  async copyReadAnswer(win, wc, svc, { sels, baseline, btnWaitMs = 30000, readMs = 2000 } = {}) {
    const t0 = Date.now();
    const secs = () => Math.round((Date.now() - t0) / 1000);
    const fail = (method, reason, responses, extra = "") => {
      this.ketLog(`COPY-READ fail method=${method ?? "-"} seconds=${secs()} chars=0 baseline=${baseline} responses=${responses ?? "?"} reason=${JSON.stringify(String(reason).slice(0, 160))}${extra}`);
      return { ok: false, reason: String(reason) };
    };
    const clip = this.getClipboard();
    if (!clip || typeof clip.readText !== "function" || typeof clip.writeText !== "function") {
      return fail("-", "clipboard unavailable in the main process");
    }
    // V5.14.21 PATCH 3: ask() hands over the ALREADY-stringified selector literal
    // (const sels = JSON.stringify(svc.responses)). Stringifying it again put a string
    // on the page, `for (const sel of sels)` walked its characters, querySelector threw,
    // and every wait tick reported "no Copy button". A string is used as-is.
    const selsLit = typeof sels === "string" ? sels : JSON.stringify(sels ?? svc.responses ?? []);

    // In-page: find the LAST response's exact-"Copy" button (aria-label "Copy", never
    // a code-block "Copy code" button, visible), report the response count + centre rect.
    // V5.14.21 PATCH 1: also returns DIAGNOSTICS (raw model-response count, every
    // button aria-label in the last response, Copy-candidate visibility) so a miss is
    // diagnosable from ket-send.log alone.
    // V5.14.21 PATCH 3b: these inner scripts return PLAIN OBJECTS — askJs stringifies
    // once and parseJs parses once (the COPYBTN-PROBE's JSON.stringify style would
    // double-encode: found would be a string and found.found undefined on the live page).
    const findJs = `/* KET-COPYREAD-FIND */ (async () => {
      const sels = ${selsLit};
      const sleep = (ms) => new Promise((r) => { try { setTimeout(r, ms); } catch { r(); } });
      const vis = (e) => { try { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden"; } catch { return false; } };
      const labelOf = (b) => ((b.getAttribute("aria-label") || "") + " " + (b.getAttribute("data-testid") || "") + " " + (b.getAttribute("title") || "") + " " + (b.getAttribute("data-tooltip") || "") + " " + String(b.innerText || "").trim().slice(0, 24)).replace(/\\s+/g, " ").trim();
      const isCopy = (b) => { if (!b) return false; if (b.closest("code-block, pre, .code-block, [class*='code-block']")) return false; const l = labelOf(b); return /copy/i.test(l) && !/code/i.test(l); };
      const qsa = (r, sel) => { if (!r) return []; try { const x = r.querySelectorAll(sel); return x ? [...x] : []; } catch { return []; } };
      // a site may use real buttons, role=button divs or menu items: try the wide list first
      const btnsIn = (r) => { const wide = qsa(r, "button, [role='button'], [role='menuitem']"); return wide.length ? wide : qsa(r, "button"); };
      const pickBtn = (r) => btnsIn(r).filter((b) => isCopy(b) && vis(b));
      const mr = document.querySelectorAll("model-response");
      let last = mr.length ? mr[mr.length - 1] : null, count = mr.length;
      if (!last) { for (const sel of sels) { let all = []; try { all = document.querySelectorAll(sel); } catch { all = []; } if (all.length) { last = all[all.length - 1]; count = all.length; break; } } }
      if (!last) return { found: false, count: 0, mr: mr.length };
      const root = last.closest("model-response, conversation-turn") || last.closest(".conversation-container") || last;
      const qs = (r, sel) => { if (!r) return null; try { return typeof r.querySelector === "function" ? r.querySelector(sel) : null; } catch { return null; } };
      const BODY_SEL = "message-content, .markdown, .prose, [class*='markdown'], [class*='response']";
      const bodyOf = () => qs(last, BODY_SEL) || last;
      // V5.14.9: the action bar (and its Copy button) stays hidden until the turn is hovered
      // or focused, on BOTH Gemini and ChatGPT. Ask the page to reveal it, wait a frame, look
      // again - this is why the old probe kept reporting "no visible Copy button".
      const reveal = () => {
        try {
          last.scrollIntoView({ block: "center" });
          for (const t of ["mouseover", "mouseenter", "mousemove"]) {
            const ev = new MouseEvent(t, { bubbles: true, clientX: 8, clientY: 8 });
            last.dispatchEvent(ev);
            const inner = bodyOf();
            if (inner && inner !== last) inner.dispatchEvent(ev);
          }
          last.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
          const anyBtn = root.querySelector("button, [role='button']");
          if (anyBtn) anyBtn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        } catch { /* hover is best effort */ }
      };
      reveal();
      let btns = pickBtn(root);
      if (!btns.length) { await sleep(120); reveal(); btns = pickBtn(root); }
      if (!btns.length && root.parentElement) btns = pickBtn(root.parentElement);
      const aria = btnsIn(root).map(labelOf).filter(Boolean).slice(0, 20);
      const cands = btnsIn(root).filter((b) => isCopy(b)).length;
      if (!btns.length) {
        // V5.14.9 fallback payload: the rendered answer text, for the DOM reader
        let text = "";
        try { text = String(bodyOf().innerText || "").trim(); } catch { text = ""; }
        return { found: false, count, mr: mr.length, aria, cands, visCands: 0, text };
      }
      btns[0].scrollIntoView({ block: "center" });
      const r0 = btns[0].getBoundingClientRect();
      return { found: true, count, mr: mr.length, aria, cands, visCands: btns.length, rect: [Math.round(r0.x + r0.width / 2), Math.round(r0.y + r0.height / 2)] };
    })()`;
    // In-page click (methods a + b): re-find and click.
    const clickJs = `/* KET-COPYREAD-CLICK */ (async () => {
      const sels = ${selsLit};
      const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden"; };
      const pickBtn = (root) => [...root.querySelectorAll("button")].filter((b) => /^copy$/i.test(b.getAttribute("aria-label") || "") && !b.closest("code-block, pre") && vis(b));
      const mr = document.querySelectorAll("model-response");
      let last = mr.length ? mr[mr.length - 1] : null;
      if (!last) { for (const sel of sels) { const all = document.querySelectorAll(sel); if (all.length) { last = all[all.length - 1]; break; } } }
      if (!last) return { ok: false };
      const root = last.closest("model-response, conversation-turn") || last.closest(".conversation-container") || last;
      const btns = pickBtn(root).length ? pickBtn(root) : (root.parentElement ? pickBtn(root.parentElement) : []);
      if (!btns.length) return { ok: false };
      btns[0].click();
      return { ok: true };
    })()`;

    // Wait (up to btnWaitMs) until a NEW response exists AND it has a visible Copy button.
    // V5.14.21 PATCH 1: nothing is swallowed silently — a thrown executeJavaScript and a
    // raw page error (askJs returns {error}) are both kept and logged in the fail line.
    let found = null;
    let lastSeen = null; // what the probe last reported (button present but old response = a different error)
    let domSeen = null;  // V5.14.9: no Copy button, but the new answer's text IS on the page
    let lastRaw = null, lastErr = null;
    const findStart = Date.now();
    const findDeadline = findStart + btnWaitMs;
    // V5.14.9: a site that hides its action bar should not cost the whole button wait. If the
    // new answer's TEXT is readable for this long and no button showed up, stop waiting for a
    // button and read the answer from the page instead (the DOM fallback below).
    const domEarlyMs = 6000;
    while (Date.now() < findDeadline) {
      try {
        lastRaw = await wc.executeJavaScript(askJs(findJs), true);
        found = parseJs(lastRaw, null);
        lastErr = null;
      } catch (e) {
        lastErr = String((e && e.message) || e);
        found = null;
      }
      if (found && found.found) lastSeen = found;
      if (found && found.found && found.count > baseline) break;
      if (found && !found.found && typeof found.text === "string" && found.text) domSeen = found;
      found = null;
      if (domSeen && Date.now() - findStart >= domEarlyMs) break; // read the page text instead
      await sleep(500);
    }
    const diag = ` raw=${JSON.stringify(String(lastRaw ?? "null").slice(0, 300))}${lastErr ? ` execErr=${JSON.stringify(lastErr)}` : ""}`;
    if (!found && lastSeen && !(lastSeen.count > baseline)) {
      return fail("-", `no NEW response above the baseline (baseline=${baseline}, responses=${lastSeen.count}) — the old answer would have been copied`, lastSeen.count, diag);
    }
    if (!found) {
      // V5.14.9: no Copy button anywhere on the new answer. Before failing, read the answer
      // straight from the page: the SAME last response, its rendered text, polled until it
      // stops changing. A hidden action bar can no longer block a consult.
      const dom = await this.readAnswerText(wc, svc, { sels, baseline });
      if (dom.ok) {
        this.ketLog(`COPY-READ ok via=dom seconds=${secs()} chars=${dom.text.length} baseline=${baseline} responses=${dom.count}`);
        return { ok: true, text: dom.text, via: "dom" };
      }
      const d = lastSeen ?? (found || {});
      return fail("-", `no visible Copy button appeared on the new answer and its page text could not be read (${dom.reason}) (mr=${d.mr ?? "?"}, copyCandidates=${d.cands ?? "?"}/${d.visCands ?? "?"} visible, aria=${JSON.stringify((d.aria ?? []).slice(0, 10))})`, lastSeen && lastSeen.count, diag);
    }
    if (!(found.count > baseline)) return fail("-", "no NEW response above the baseline (the old answer would have been copied)", found.count);

    // Save the user's clipboard (text + image), then plant a unique sentinel.
    let savedText = null, savedImage = null, savedImageAvailable = false;
    try { savedText = clip.readText(); } catch { /* keep null */ }
    try { if (typeof clip.readImage === "function") { savedImage = clip.readImage(); savedImageAvailable = true; } } catch { /* text-only */ }
    if (savedText === null && !savedImageAvailable) return fail("-", "could not read the clipboard, so it cannot be restored");
    const sentinel = "KET-COPY-READ-SENTINEL-" + Date.now() + "-" + Math.random().toString(36).slice(2);
    clip.writeText(sentinel);
    // Poll readText() until it differs from the sentinel (= the click copied the answer).
    const readUntilChanged = async (ms) => {
      const dl = Date.now() + ms;
      while (Date.now() < dl) {
        let t = null;
        try { t = clip.readText(); } catch { t = null; }
        if (typeof t === "string" && t !== sentinel) return t;
        await sleep(100);
      }
      return null;
    };
    const inPageClick = async () => {
      let r = null;
      try { r = parseJs(await wc.executeJavaScript(askJs(clickJs), true), null); } catch { r = null; }
      return Boolean(r && r.ok);
    };

    let copiedText = null, method = "a";
    let tried = []; // V5.14.21 PATCH 6: track which methods succeeded/failed
    // PATCH 9: each click method is one unit so the method that worked last time on this
    // instance can run FIRST, with the others kept as fallbacks in their original order.
    // No timeouts, readMs, sentinel or clipboard-restore logic changed.
    // method a: plain in-page element.click()
    const runA = async () => {
      method = "a";
      await inPageClick();
      copiedText = await readUntilChanged(readMs);
      tried.push(copiedText !== null ? "a:ok" : "a:fail");
    };
    // method b: grant clipboard permissions on the consult session, click again
    const runB = async () => {
      method = "b";
      const sess = wc.session ?? null;
      let prevReq = null, prevCheck = null, hadReq = false, hadCheck = false;
      try {
        if (sess && typeof sess.setPermissionRequestHandler === "function") {
          hadReq = typeof sess.getPermissionRequestHandler === "function";
          if (hadReq) prevReq = sess.getPermissionRequestHandler();
          sess.setPermissionRequestHandler((w, perm, cb) => { try { cb(true); } catch { /* gone */ } });
        }
        if (sess && typeof sess.setPermissionCheckHandler === "function") {
          hadCheck = typeof sess.getPermissionCheckHandler === "function";
          if (hadCheck) prevCheck = sess.getPermissionCheckHandler();
          sess.setPermissionCheckHandler(() => true);
        }
      } catch { /* permissions unavailable — the click below still runs */ }
      try {
        await inPageClick();
        copiedText = await readUntilChanged(readMs);
        tried.push(copiedText !== null ? "b:ok" : "b:fail");
      } finally {
        try { if (sess && typeof sess.setPermissionRequestHandler === "function") sess.setPermissionRequestHandler(hadReq ? prevReq : null); } catch { /* best effort */ }
        try { if (sess && typeof sess.setPermissionCheckHandler === "function") sess.setPermissionCheckHandler(hadCheck ? prevCheck : null); } catch { /* best effort */ }
      }
    };
    // method c: CDP debugger — focus emulation + real mouse events at the button centre
    // (works while the ghost window stays hidden, unlike anything that needs real focus)
    const runC = async () => {
      method = "c";
      let weAttached = false, emuOn = false;
      try {
        try { wc.debugger.attach("1.3"); weAttached = true; }
        catch (e) { if (!/already attached/i.test(String((e && e.message) || e))) throw e; } // already attached: sendCommand still works
        try { await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true }); emuOn = true; } catch { /* emulate may be blocked */ }
        const [x, y] = found.rect || [10, 10];
        for (const ev of [
          { type: "mouseMoved", x, y },
          { type: "mousePressed", x, y, button: "left", clickCount: 1, buttons: 1 },
          { type: "mouseReleased", x, y, button: "left", clickCount: 1 },
        ]) await wc.debugger.sendCommand("Input.dispatchMouseEvent", ev);
        copiedText = await readUntilChanged(readMs + 500);
        tried.push(copiedText !== null ? "c:ok" : "c:fail");
      } catch (e) { this.ketLog("COPY-READ debugger error " + String((e && e.message) || e)); }
      finally {
        try { if (emuOn) await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false }); } catch { /* best effort */ }
        try { if (weAttached) wc.debugger.detach(); } catch { /* best effort */ }
      }
    };
    // method d: last resort — focus the window, send real input events, give focus back
    const runD = async () => {
      method = "d";
      const wasFocused = typeof win.isFocused === "function" ? win.isFocused() : false;
      try {
        if (typeof win.focus === "function") win.focus();
        const [x, y] = found.rect || [10, 10];
        if (typeof wc.sendInputEvent === "function") {
          wc.sendInputEvent({ type: "mouseMove", x, y });
          wc.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
          wc.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
        }
        copiedText = await readUntilChanged(readMs);
        tried.push(copiedText !== null ? "d:ok" : "d:fail");
      } finally {
        try { if (!wasFocused && typeof win.blur === "function") win.blur(); } catch { /* best effort */ }
      }
    };
    const runners = { a: runA, b: runB, c: runC, d: runD };
    // PATCH 9: remembered method first, then the rest in the original a,b,c,d order.
    // A fresh instance (or a failed remember) uses plain a,b,c,d. Failure stays loud.
    const allMethods = ["a", "b", "c", "d"];
    const first = allMethods.includes(this.lastCopyMethod) ? this.lastCopyMethod : null;
    const runOrder = first ? [first, ...allMethods.filter((m) => m !== first)] : allMethods;
    try {
      for (const m of runOrder) {
        if (copiedText !== null) break;
        await runners[m]();
      }
    } finally {
      // ALWAYS restore the user's clipboard, success or failure.
      try { if (savedText !== null) clip.writeText(savedText); } catch { /* best effort */ }
      try { if (savedImageAvailable && savedImage && typeof clip.writeImage === "function") clip.writeImage(savedImage); } catch { /* best effort */ }
    }
    if (typeof copiedText === "string") {
      this.lastCopyMethod = method; // PATCH 9: remember the method that worked
      this.ketLog(`COPY-READ ok method=${method} seconds=${secs()} chars=${copiedText.length} baseline=${baseline} responses=${found.count} tried=${tried.join(",")} head=${JSON.stringify(copiedText.slice(0, 60))} tail=${JSON.stringify(copiedText.slice(-60))}`);
      return { ok: true, text: copiedText };
    }
    return fail(method, "the Copy button never changed the clipboard (click methods a/b/c/d all failed)", found.count);
  }

  /**
   * V5.14.9: DOM text fallback for copyReadAnswer. Reads the LAST response's rendered text
   * from the page and waits until it stops changing, so a site that hides or renames its
   * Copy button never blocks a consult. The text is returned as the page rendered it.
   */
  async readAnswerText(wc, svc, { sels, baseline = 0, waitMs = 9000, stablePolls = 3 } = {}) {
    const selsLit = typeof sels === "string" ? sels : JSON.stringify(sels ?? svc.responses ?? []);
    const probe = `/* KET-COPYREAD-DOM */ (async () => {
      const sels = ${selsLit};
      const mr = document.querySelectorAll("model-response");
      let last = mr.length ? mr[mr.length - 1] : null, count = mr.length;
      if (!last) { for (const sel of sels) { let all = []; try { all = document.querySelectorAll(sel); } catch { all = []; } if (all.length) { last = all[all.length - 1]; count = all.length; break; } } }
      if (!last) return { count: 0, stop: false, text: "" };
      const lastRoot = last.closest("model-response, conversation-turn") || last.closest(".conversation-container") || last;
      const body = lastRoot.querySelector("message-content, .markdown, .prose, [class*='markdown'], [class*='response']") || lastRoot;
      const stop = [...document.querySelectorAll("button")].some((b) => b.offsetParent !== null && /\bstop\b/i.test((b.getAttribute("aria-label") || "") + " " + (b.innerText || "")));
      return { count, stop, text: String(body.innerText || "").trim() };
    })()`;
    const deadline = Date.now() + Math.max(1000, Number(waitMs) || 9000);
    let lastText = "", stable = 0, count = 0, sawNew = false;
    while (Date.now() < deadline) {
      let r = null;
      try { r = parseJs(await wc.executeJavaScript(askJs(probe), true), null); } catch { r = null; }
      if (r && typeof r === "object") {
        count = Number(r.count) || 0;
        if (count > baseline) sawNew = true;
        const t = String(r.text ?? "");
        if (r.stop === true) { stable = 0; lastText = t; }
        else if (t && t === lastText) { stable += 1; if (sawNew && stable >= stablePolls) return { ok: true, text: t, count }; }
        else { stable = 0; lastText = t; }
      }
      await sleep(400);
    }
    if (sawNew && lastText) return { ok: true, text: lastText, count };
    return { ok: false, reason: sawNew ? "the answer text was empty" : `no new response above the baseline (baseline=${baseline}, responses=${count})`, count };
  }

  async ensureWindow(startUrl, resumeUrl = "") {
    if (!this.makeWindow) throw new Error("Web consult unavailable in this build.");
    // V5.14.3 retest fix: a window the user CLOSED (destroyed) is RE-CREATED. The old
    // code kept the dead window forever and every later consult died with
    // "Object has been destroyed" until an app restart — closing the popped CAPTCHA
    // window used to brick the whole web-AI side.
    if (!this.win || (typeof this.win.isDestroyed === "function" && this.win.isDestroyed())) this.win = this.makeWindow();
    const wc = this.win.webContents;
    let cur = "";
    try { cur = (typeof wc.getURL === "function" ? wc.getURL() : wc.url?.()) ?? ""; } catch { /* gone */ }
    // Staying on the page keeps the conversation (webgen fix rounds reuse the context) and
    // avoids re-booting the SPA (fewer full loads = fewer bot checks). Reload only when we
    // are not on the service's fresh-chat page anymore.
    // PATCH 22: with a resumeUrl (a saved ChatGPT chat) the window is taken to THAT page
    // instead of the service home; without one the expression is exactly as before.
    const target = resumeUrl || startUrl;
    const samePage = resumeUrl ? sameChatPage(cur, target) : (cur && (cur === startUrl || cur.split("#")[0] === startUrl));
    if (typeof this.win.ketGhost === "function") { try { this.win.ketGhost(); } catch { /* gone */ } }
    if (!samePage) await loadWithTimeout(this.win, target);
    if (typeof this.win.ketGhost === "function" && process.env.KET_WEB_CONSULT_DEBUG === "1") {
      try {
        const vis = await this.win.webContents.executeJavaScript("document.visibilityState + ' focus=' + document.hasFocus()");
        require("fs").appendFileSync(require("path").join(require("electron").app.getPath("userData"), "ket-vis.log"), new Date().toISOString() + " " + startUrl + " -> " + vis + "\n");
      } catch { /* diagnostics only */ }
    }
    return this.win;
  }

  /** Wait until a visible editor exists (SPA boot can take seconds on slow links). */
  async waitForEditor(wc, svc, { timeoutMs = 20000, log } = {}) {
    const sels = JSON.stringify(svc.editors);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const r = parseJs(await wc.executeJavaScript(askJs(`(async () => {
        const sels = ${sels};
        for (const sel of sels) { const el = document.querySelector(sel); if (el && el.offsetParent !== null) return "ok"; }
        return "wait";
      })()`), true));
      if (r === "ok") return true;
      await sleep(150);
    }
    log?.(`editor not found for ${svc.id} after ${Math.round(timeoutMs / 1000)} s`);
    return false;
  }

  /** Types q into the visible editor, VERIFIES it landed, falls back to two alternatives. */
  async typeInto(wc, svc, q) {
    const sels = JSON.stringify(svc.editors);
    const focus = await wc.executeJavaScript(askJs(`(async () => {
      const sels = ${sels};
      let el = null;
      for (const sel of sels) { el = document.querySelector(sel); if (el && el.offsetParent !== null) break; el = null; }
      if (!el) return "no-editor";
      el.focus(); el.click();
      return "ok";
    })()`), true).then((r) => parseJs(r));
    if (focus !== "ok") return { ok: false, error: "no-editor" };
    // V5.14.3 Phase 4: human-paced typing (chunks + natural jitter) instead of one
    // instant robot dump — gentle on the sites, same verification + fallbacks
    await this.clearEditor(wc, svc); // V5.14.11: no leftover draft next to the new prompt
    await this.humanInsert(wc, q);
    await sleep(150);
    if (await this.editorHasText(wc, svc, q)) return { ok: true };
    // fallback 1: clear, then execCommand insertText (works on ProseMirror + plain textareas)
    // V5.14.6 Angular/Quill hardening: the insert is followed by a REAL InputEvent
    // (inputType insertText) so Angular's form state registers it, with a raw textContent
    // write as the last resort — a silent execCommand is what kept Gemini's send button
    // disabled and the message stuck in the box.
    await wc.executeJavaScript(askJs(`(async () => {
      const sels = ${sels};
      let el = null;
      for (const sel of sels) { el = document.querySelector(sel); if (el && el.offsetParent !== null) break; el = null; }
      if (!el) return "no-editor";
      el.focus();
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        const set = Object.getOwnPropertyDescriptor(el.constructor.prototype, "value")?.set;
        set ? set.call(el, "") : (el.value = "");
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        document.execCommand("selectAll"); document.execCommand("delete");
      }
      const ok = document.execCommand("insertText", false, ${JSON.stringify(q)});
      if (!ok || !el.innerText.trim()) el.textContent = ${JSON.stringify(q)};
      el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: ${JSON.stringify(q)} }));
      return "ok";
    })()`), true).catch(() => null);
    await sleep(350);
    if (await this.editorHasText(wc, svc, q)) return { ok: true };
    // fallback 2: value setter + input event (React controlled textareas)
    await wc.executeJavaScript(askJs(`(async () => {
      const sels = ${sels};
      let el = null;
      for (const sel of sels) { el = document.querySelector(sel); if (el && el.offsetParent !== null) break; el = null; }
      if (!el || (el.tagName !== "TEXTAREA" && el.tagName !== "INPUT")) return "not-textarea";
      const set = Object.getOwnPropertyDescriptor(el.constructor.prototype, "value")?.set;
      set ? set.call(el, ${JSON.stringify(q)}) : (el.value = ${JSON.stringify(q)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return "ok";
    })()`), true).catch(() => null);
    await sleep(250);
    if (await this.editorHasText(wc, svc, q)) return { ok: true };
    return { ok: false, error: "typing-verify-failed" };
  }

  /** V5.14.3 Phase 4: human-paced typing. Short asks go in as one insert; a long
   *  prompt goes in in 3-5 chunks with jittered, human-scale pauses between them
   *  (gentle automation of the user's own signed-in session — never hammering). */
  async humanInsert(wc, q) {
    if (q.length < 120) {
      try { wc.insertText(q); } catch { /* fall through to the alternatives */ }
      return;
    }
    const target = Math.min(5, Math.max(3, Math.round(q.length / 150)));
    const size = Math.ceil(q.length / target);
    for (let i = 0; i < q.length; i += size) {
      const chunk = q.slice(i, i + size);
      if (i > 0) { // V5.14.16 caret: after chunk 1 the editor leaves the caret short of the end; move it to the end first
        try {
          if (typeof wc.executeJavaScript === "function") {
            const moved = await wc.executeJavaScript('(() => { try { const el = document.activeElement; if (!el) return "none"; if (el.isContentEditable) { const r = document.createRange(); r.selectNodeContents(el); r.collapse(false); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); return "ce"; } if (typeof el.setSelectionRange === "function" && typeof el.value === "string") { el.setSelectionRange(el.value.length, el.value.length); return "ta"; } return "other"; } catch (e) { return "err"; } })()');
            try { this.ketLog("CARET to end before chunk at " + i + ": " + moved); } catch {}
          }
        } catch { /* best effort */ }
      }
      try { wc.insertText(chunk); } catch { return; /* verification + fallbacks handle it */ }
      if (i + size < q.length) await sleep(120 + Math.floor(Math.random() * 260));
    }
  }

  /** V5.14.11: Gemini restores an unsent draft, so the new prompt landed NEXT to old text (3 prompts
   *  in one box, never sent). Empty the editor with trusted editing commands before typing.
   *  Returns the leftover length (0 = empty, -1 = no editor). Does nothing when already empty. */
  async clearEditor(wc, svc) {
    const sels = JSON.stringify(svc.editors);
    const probe = async () => wc.executeJavaScript(askJs(`(async () => {
      const sels = ${sels};
      let el = null;
      for (const sel of sels) { el = document.querySelector(sel); if (el && el.offsetParent !== null) break; el = null; }
      if (!el) return -1;
      el.focus();
      return String(el.value ?? el.innerText ?? "").trim().length;
    })()`), true).then((x) => parseJs(x, -1)).catch(() => -1);
    let len = await probe();
    for (let i = 0; i < 3 && len > 0; i += 1) {
      try { wc.selectAll(); } catch { /* gone */ }
      await sleep(80);
      try { wc.delete(); } catch { /* gone */ }
      await sleep(200);
      len = await probe();
    }
    if (len > 0) {
      await wc.executeJavaScript(askJs(`(async () => {
        const sels = ${sels};
        let el = null;
        for (const sel of sels) { el = document.querySelector(sel); if (el && el.offsetParent !== null) break; el = null; }
        if (!el) return "no-editor";
        el.focus();
        document.execCommand("selectAll"); document.execCommand("delete");
        if (String(el.value ?? el.innerText ?? "").trim()) {
          if (el.isContentEditable) el.innerHTML = "<p><br></p>";
          el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "deleteContentBackward" }));
        }
        return "ok";
      })()`), true).catch(() => null);
      await sleep(250);
      len = await probe();
    }
    return len;
  }

  /** True when the editor holds (nearly) the whole prompt. */
  async editorHasText(wc, svc, q) {
    const sels = JSON.stringify(svc.editors);
    const r = await wc.executeJavaScript(askJs(`(async () => {
      const sels = ${sels};
      let el = null;
      for (const sel of sels) { el = document.querySelector(sel); if (el && el.offsetParent !== null) break; el = null; }
      if (!el) return { len: -1 };
      const t = String(el.value ?? el.innerText ?? "");
      return { len: t.trim().length, tail: t.trim().slice(-60) };
    })()`), true).then((x) => parseJs(x, { len: -1 }));
    if (r && typeof r.tail === "string") {
      const norm = (s) => String(s).replace(/\s+/g, " ").trim();
      const want = norm(q).slice(-24);
      const got = norm(r.tail);
      if (want && !got.endsWith(want)) {
        try { this.ketLog("TYPED-CHECK tail mismatch got=" + JSON.stringify(got.slice(-40)) + " want=" + JSON.stringify(want)); } catch {}
        return false;
      }
    }
    return r && r.len >= Math.max(0, Math.min(q.length, q.length * 0.95));
  }

  /** Clicks the send button; returns true when something was clicked.
   *  V5.14.6: buttons labelled microphone/voice/stop are SKIPPED — on Gemini the mic
   *  button carries an svg too and used to eat the click meant for Send. */
  async clickSend(wc, svc) {
    const r = await wc.executeJavaScript(askJs(`(async () => {
      const sels = ${JSON.stringify(svc.sendButtons ?? [])};
      for (const sel of sels) {
        for (const b of document.querySelectorAll(sel)) {
          if (!b.disabled && b.getAttribute("aria-disabled") !== "true" && b.offsetParent !== null) {
            const label = (b.getAttribute("aria-label") || b.innerText || "").toLowerCase();
            if (label.includes("microphone") || label.includes("voice") || label.includes("stop")) continue;
            b.click();
            return "clicked";
          }
        }
      }
      return "no-button";
    })()`), true).then((x) => parseJs(x));
    return r === "clicked";
  }

  /** V5.14.6: presses Enter the way a person does — synthetic KeyboardEvents on the
   *  focused editor first (Quill/ProseMirror listen for the DOM event), then the
   *  window-level key events. Used only when the send button demonstrably did nothing. */
  async pressEnter(wc) {
    await wc.executeJavaScript(askJs(`(async () => {
      const el = document.activeElement;
      if (!el) return;
      for (const type of ["keydown", "keypress", "keyup"]) {
        el.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      }
    })()`), true).catch(() => null);
    wc.focus();
    wc.sendInputEvent({ type: "keyDown", keyCode: "Return" });
    wc.sendInputEvent({ type: "char", keyCode: "\r" });
    wc.sendInputEvent({ type: "keyUp", keyCode: "Return" });
  }

  /** V5.14.7b: a REAL (trusted) mouse click on Send via Electron input events — some sites ignore el.click(). */
  async clickSendTrusted(wc, svc) {
    try {
      const r = await wc.executeJavaScript(askJs(`(async () => {
        const sels = ${JSON.stringify(svc.sendButtons ?? [])};
        for (const sel of sels) {
          for (const b of document.querySelectorAll(sel)) {
            if (b.disabled || b.getAttribute("aria-disabled") === "true" || b.offsetParent === null) continue;
            const label = (b.getAttribute("aria-label") || b.innerText || "").toLowerCase();
            if (label.includes("microphone") || label.includes("voice") || label.includes("stop") || label.includes("dictate")) continue;
            const rc = b.getBoundingClientRect();
            if (rc.width < 4 || rc.height < 4) continue;
            return { x: Math.round(rc.left + rc.width / 2), y: Math.round(rc.top + rc.height / 2) };
          }
        }
        return null;
      })()`), true).then((x) => parseJs(x, null));
      if (!r) return false;
      wc.focus();
      wc.sendInputEvent({ type: "mouseMove", x: r.x, y: r.y });
      wc.sendInputEvent({ type: "mouseDown", x: r.x, y: r.y, button: "left", clickCount: 1 });
      wc.sendInputEvent({ type: "mouseUp", x: r.x, y: r.y, button: "left", clickCount: 1 });
      return true;
    } catch { return false; }
  }

  /** V5.14.7 diagnostic: when a send fails, record what the page looked like. */
  async debugSnapshot(wc, svc, extra = {}) {
    try {
      const info = await wc.executeJavaScript(askJs(`(async () => {
        const sels = ${JSON.stringify(svc.editors)};
        let el = null, used = "";
        for (const sel of sels) { el = document.querySelector(sel); if (el && el.offsetParent !== null) { used = sel; break; } el = null; }
        const ae = document.activeElement;
        const btns = [...document.querySelectorAll("button")].filter((b) => b.offsetParent !== null).slice(-40).map((b) => ({ cls: String(b.className).slice(0, 80), label: (b.getAttribute("aria-label") || "").slice(0, 60), text: (b.innerText || "").trim().slice(0, 30), disabled: b.disabled, ariaDisabled: b.getAttribute("aria-disabled") }));
        const dialogs = [...document.querySelectorAll("[role=dialog], mat-dialog-container, .cdk-overlay-pane")].map((d) => (d.innerText || "").trim().slice(0, 200));
        return { url: location.href, editorSel: used, editorTag: el ? el.tagName : null, editorLen: el ? String(el.value ?? el.innerText ?? "").trim().length : -1, active: ae ? (ae.tagName + "." + String(ae.className).slice(0, 60)) : null, buttons: btns, dialogs };
      })()`), true).then((x) => parseJs(x, null));
      let more = null;
      try {
        more = await wc.executeJavaScript(askJs(`(async () => {
          const sb = ${JSON.stringify(svc.sendButtons ?? [])};
          const matches = sb.map((sel) => { const all = [...document.querySelectorAll(sel)]; const b = all[0]; return { sel, n: all.length, first: b ? { disabled: !!b.disabled, ariaDisabled: b.getAttribute("aria-disabled"), shown: b.offsetParent !== null, label: (b.getAttribute("aria-label") || b.innerText || "").slice(0, 40), cls: String(b.className).slice(0, 60) } : null }; });
          const toasts = [...document.querySelectorAll("[role=alert], [role=status], .mat-mdc-snack-bar-container, snack-bar-container, [class*=error]")].map((n) => (n.innerText || "").trim().slice(0, 160)).filter(Boolean).slice(0, 6);
          const ed = document.querySelector("div.ql-editor"); return { edCls: ed ? String(ed.className) : null, edBlank: ed ? ed.classList.contains("ql-blank") : null, edHtml: ed ? ed.innerHTML.slice(0, 200) : null, vis: document.visibilityState, focus: document.hasFocus(), matches, toasts, bodyTail: (document.body ? document.body.innerText : "").trim().slice(-500) };
        })()`), true).then((x) => parseJs(x, null));
      } catch { more = null; }
      const rec = { at: new Date().toISOString(), service: svc.name, ...extra, more, page: info }; // V5.14.7b richer snapshot
      require("fs").appendFileSync(path.join(path.dirname(this.recipesFile), "webconsult-debug.log"), JSON.stringify(rec) + "\n", "utf8");
    } catch { /* diagnostics must never break a consult */ }
  }

  /** Post-send state: editor length + URL (used to confirm the message really went out). */
  async sendState(wc, svc) {
    return wc.executeJavaScript(askJs(`(async () => {
      const sels = ${JSON.stringify(svc.editors)};
      let el = null;
      for (const sel of sels) { el = document.querySelector(sel); if (el && el.offsetParent !== null) break; el = null; }
      return { edLen: el ? String(el.value ?? el.innerText ?? "").trim().length : 0, url: location.href };
    })()`), true).then((x) => parseJs(x, { edLen: 0, url: "" }));
  }

  /** Pops the window and waits (patiently, deadline-bounded) until the user acted.
   *  V5.14.3 fix: a captcha probe returns null when the page is CLEAN — the old
   *  parseJs(r, true) turned that null into "still there", so a solved CAPTCHA kept
   *  Ket waiting until the full deadline instead of resuming the moment it cleared. */
  async popAndWait(win, wc, checkJs, label, waitMs) {
    try { win.setBounds({ width: 1100, height: 850 }); win.show(); win.focus(); } catch { /* gone */ }
    const deadline = Date.now() + waitMs;
    let still = true;
    while (Date.now() < deadline) {
      await sleep(2000);
      try {
        const parsed = parseJs(await wc.executeJavaScript(askJs(checkJs), true), null);
        still = parsed !== null && parsed !== false;  // null = probe clean · false = boolean probe: no
      } catch { still = true; /* a failed probe keeps the wait (deadline-bounded) */ }
      if (!still) break;
    }
    try { win.hide(); } catch { /* gone */ }
    return !still;
  }

  /** V5.14.5: waits for the upload chip/preview of one file to appear. A short confirm
   *  window decides whether THIS route took; an "uploading…" state extends the wait to the
   *  full patient budget (big files are normal, not an error). */
  async waitForChip(wc, svc, names, { confirmMs = 12000, uploadMs = 60000, stale = () => false } = {}) {
    let deadline = Date.now() + confirmMs;
    while (Date.now() < deadline) {
      if (stale()) return { ok: false, stopped: true };
      const r = parseJs(await wc.executeJavaScript(askJs(attachChipProbeJs(svc, names)), true).catch(() => null), null);
      if (r && r.ok) return { ok: true, via: r.via };
      if (r && r.uploading) deadline = Math.max(deadline, Date.now() + uploadMs); // a real upload in flight — be patient
      await sleep(1500);
    }
    return { ok: false };
  }

  /** V5.14.5: REAL file uploads. Routes A→B→C per file, each verified by its chip
   *  before the next is tried. A file no chat would take is NOT an error — it is
   *  reported in `failed` and the ask continues (the caller carries its own text
   *  fallback). Notes go to onNote ("Uploading notes.pdf to ChatGPT…"). */
  async uploadAttachments(wc, svc, files, { onNote = null, stale = () => false, confirmMs = 12000, uploadMs = 60000 } = {}) {
    const attached = [];
    const failed = [];
    for (const a of files) {
      onNote?.(`Uploading ${a.name} to ${svc.name}…`);
      let via = null;
      const routes = [[uploadViaInputJs, "input"], [uploadViaDropJs, "drop"]];
      if (/^image\//.test(a.mime)) routes.push([uploadViaPasteJs, "paste"]);  // a screenshot paste
      for (const [routeJs, routeName] of routes) {
        if (stale()) return { attached, failed, stopped: true };
        const r = parseJs(await wc.executeJavaScript(askJs(routeJs(a, svc)), true).catch(() => null), null);
        if (!r || !r.ok) continue;                       // this route is not available on this page
        const v = await this.waitForChip(wc, svc, [a.name], { confirmMs, uploadMs, stale });
        if (v.ok) { via = v.via || r.via || routeName; break; }
      }
      if (via) { attached.push(a.name); onNote?.(`${a.name} is attached to ${svc.name} (${via}).`); }
      else { failed.push({ name: a.name, error: "the chat did not confirm the upload" }); onNote?.(`${svc.name} did not take ${a.name} as an upload — continuing as text.`); }
    }
    return { attached, failed };
  }

  /** V5.14.5: the files the web AI sends BACK (images + download links in the new answer) */
  async extractMedia(wc, svc) {
    const r = parseJs(await wc.executeJavaScript(askJs(webMediaProbeJs(svc)), true).catch(() => null), null);
    const items = (r?.items ?? []).filter((m) => m && m.b64 && m.b64.length > 64).slice(0, MAX_MEDIA_ITEMS);
    return { items };
  }

  /** Returns { ok, answer, service } or { ok:false, needsLogin|captcha|reason, service }.
   *  With { visible:true }, a login wall / CAPTCHA pops the window up; once the user acts,
   *  the SAME ask continues automatically. onUserNotify(msg) tells the CHAT UI the moment
   *  a human hand is needed ("CAPTCHA detected — please solve to continue"). A CAPTCHA
   *  wait is patient (captchaWaitMs, default 15 min): the user solves it without a race.
   *  maxChars/maxAnswerChars are raised by the web pool for code-generation jobs.
   *  V5.14.5: `attachments` ([{name, mime, b64}]) are uploaded into the chat as REAL
   *  files BEFORE the question is typed; `wantMedia` collects the images/files the web
   *  AI sends back into result.media. */
  ketLog(...parts) {
    try {
      const f = require("path").join(require("path").dirname(this.recipesFile), "ket-send.log");
      KET_LOG_FILE = f;
      const fsx = require("fs");
      try { if (fsx.statSync(f).size > 1000000) fsx.writeFileSync(f, ""); } catch { /* no file yet */ }
      fsx.appendFileSync(f, new Date().toISOString().slice(11, 23) + " [" + (this.cid ?? "----") + "] " + parts.join(" ") + "\n", "utf8");
    } catch { /* logging never breaks a send */ }
  }

  async ask(question, { serviceId, timeoutMs = 60000, settings, visible = false, loginWaitMs = 12000, captchaWaitMs = 20000, maxChars = 6000, maxAnswerChars = 8000, editorWaitMs = 5000, overheadMs = 12000, onUserNotify = null, onChunk = null, attachments = [], wantMedia = false, attachConfirmMs = 8000, attachUploadMs = 15000, autoFallback = false, resumeUrl = "", signal } = {}) {
    if (signal?.aborted) return { ok: false, aborted: true, reason: "Consult aborted." };
    this.cancelled = false;
    const abortConsult = () => this.cancel();
    signal?.addEventListener("abort", abortConsult, { once: true });
    const c0 = this.cid; this.cid = "ask";
    this.ketLog("ASK serviceId=" + (serviceId ?? "none") + " autoFallback=" + autoFallback + " busy=" + this.busy + " promptLen=" + String(question).length + " from " + String(new Error().stack).split("\n").slice(2, 5).map((s) => s.trim().replace(/^at /, "").slice(-90)).join(" <- "));
    this.cid = c0;
    if (this.busy) return { ok: false, reason: "A consult is already running." };
    this.setBusy(true);
    this.gen = (this.gen ?? 0) + 1; // a timed-out (zombie) core must never fight a newer ask
    const gen = this.gen;
    // V5.14.6 autoFallback: a pinned service is tried FIRST; with autoFallback the walk
    // continues through the remaining services, so one dead site (ERR_FAILED load, a
    // login wall, a captcha, a changed DOM) can no longer end the consult in silence —
    // the next free web AI gets the question instead. Without autoFallback the ask
    // stays single-service exactly as before (the web pool owns rotation there).
    const pinned = serviceId ? this.data.services.filter((s) => s.id === serviceId) : [];
    const candidates = autoFallback
      ? [...pinned, ...this.data.services.filter((s) => s.id !== serviceId)]
      : (serviceId ? pinned : []);
    // the WHOLE ask is hard-bounded: waiting for the page + the login/CAPTCHA windows + the
    // file uploads + the answer poll can never exceed the deadline, so busy always clears.
    const overallMs = consultDeadline({ timeoutMs, loginWaitMs, editorWaitMs, overheadMs, captchaWaitMs, visible, attachMs: attachBudgetMs(attachments) });
    const runOnce = async (opts) => {
      const r = await this.askCore(question, opts);
      if (r && r.ok && isQuestionEcho(r.answer, question)) {
        return { ok: false, echo: true, service: r.service || "Web AI", reason: `${r.service || "Web AI"} (web): the captured reply only repeated the question — no new answer was returned.` };
      }
      return r;
    };
    const runWithEchoRetry = async (opts) => {
      const first = await runOnce(opts);
      if (first?.ok || first?.echo !== true) return first;
      return runOnce(opts);
    };
    try {
      return await withDeadline((async () => {
        if (!candidates.length) return await runWithEchoRetry({ resumeUrl, serviceId, timeoutMs, settings, visible, loginWaitMs, captchaWaitMs, maxChars, maxAnswerChars, editorWaitMs, gen, onUserNotify, onChunk, attachments, wantMedia, attachConfirmMs, attachUploadMs });
        let last = null;
        for (const svc of candidates) {
          const r = await runWithEchoRetry({ resumeUrl, serviceId: svc.id, timeoutMs, settings, visible, loginWaitMs, captchaWaitMs, maxChars, maxAnswerChars, editorWaitMs, gen, onUserNotify, onChunk, attachments, wantMedia, attachConfirmMs, attachUploadMs });
          if (r.ok) return r;
          last = r;
          // a newer ask took over the window — stop touching the page entirely
          if (String(r.reason ?? "").includes("superseded")) return r;
        }
        return last;
      })(), overallMs, `${serviceId ?? "web consult"} — the whole consult`);
    } catch (e) {
      return { ok: false, reason: String(e.message ?? e), service: this.data.services.find((s) => s.id === serviceId)?.name };
    } finally { signal?.removeEventListener("abort", abortConsult); this.setBusy(false); }
  }

  async askCore(question, opts = {}) {
    const cid = Math.random().toString(36).slice(2, 6);
    this.cid = cid; this.sentWhy = "";
    this.ketLog("START svc=" + (opts.serviceId ?? "default") + " promptLen=" + String(question).length + " gen=" + (opts.gen ?? 0) + " first=" + JSON.stringify(String(question).split("\n")[0].slice(0, 60)));
    let r;
    try { r = await this.askCoreInner(question, opts); } catch (e) { this.cid = cid; this.ketLog("THROW " + String((e && e.message) || e)); throw e; }
    this.cid = cid;
    // PATCH 22: remember the ChatGPT chat this ask ran in, so the Ket session reuses it
    if (r && r.ok && opts.serviceId === "chatgpt") {
      let rawUrl = "";
      try { rawUrl = this.win?.webContents?.getURL?.() ?? ""; } catch { rawUrl = ""; }
      const valid = chatUrlFromPage(rawUrl);
      this.ketLog("CHATURL raw=" + rawUrl + " saved=" + Boolean(valid));
      if (valid) r.chatUrl = valid;
    }
    this.ketLog("RESULT ok=" + Boolean(r && r.ok) + " service=" + (r && r.service) + " sentWhy=" + JSON.stringify(this.sentWhy || "") + " answerLen=" + String((r && r.answer) || "").length + " reason=" + JSON.stringify(String((r && r.reason) || "").slice(0, 160)));
    return r;
  }

  async askCoreInner(question, { serviceId, timeoutMs = 120000, settings, visible = false, loginWaitMs = 240000, captchaWaitMs = 900000, maxChars = 6000, maxAnswerChars = 8000, editorWaitMs = 15000, gen = 0, onUserNotify = null, onChunk = null, attachments = [], wantMedia = false, attachConfirmMs = 12000, attachUploadMs = 60000, resumeUrl = "" } = {}) {
    let svc = null; // V5.14.3 retest fix: declared OUTSIDE the try — the old catch referenced
    // svc out of scope, so any failure before svc was set (a failed page load) surfaced
    // as the nonsense "svc is not defined" instead of the REAL error
    try {
      const stale = () => gen && this.gen !== gen;   // a newer ask took over this window
      const since = Date.now() - this.lastConsultAt;
      if (since < this.minGapMs) await sleep(this.minGapMs - since);
      this.lastConsultAt = Date.now();
      if (serviceId) {
        svc = this.data.services.find((s) => s.id === serviceId) ?? null;
        if (!svc) return { ok: false, reason: `No web service with id "${serviceId}".`, service: serviceId };
      } else {
        svc = this.data.services[0];
      }
      if (!svc) return { ok: false, reason: "No consult services configured." };
      // PATCH 22: a saved ChatGPT chat is resumed (same conversation all session long)
      const resumeActive = Boolean(resumeUrl) && svc.id === "chatgpt";
      this.ketLog("RESUME active=" + resumeActive + " url=" + (resumeActive ? resumeUrl : "none"));
      const win = await this.ensureWindow(svc.url, resumeActive ? resumeUrl : "");
      const wc = win.webContents;
      // V5.14: keep newlines (a flattened code spec destroys fenced files); only strip \r
      // V5.14.12: a cut prompt says so, inside the budget (the marker never pushes it over maxChars)
      const q0 = String(question).replace(/\r\n?/g, "\n");
      const q = q0.length <= maxChars ? q0 : (() => { const m = `\n\n[KET: prompt cut at ${maxChars} chars — the rest was NOT sent]`; return q0.slice(0, Math.max(0, maxChars - m.length)) + m; })();
      // V5.14.5: the real uploads — capped, cleaned; a refused file is not an error
      const { files: uploadFiles, failed: attachFailed } = normalizeAttachments(attachments);

      // ---- 1. wait for the page/editor (SPA boot) --------------------------------
      let editorReady = await this.waitForEditor(wc, svc, { timeoutMs: editorWaitMs });
      if (!editorReady) {
        // force a fresh load once (the window may sit on a dead/edge page), then wait again
        await loadWithTimeout(win, svc.url);
        await sleep(1200);
        editorReady = await this.waitForEditor(wc, svc, { timeoutMs: Math.max(2000, Math.round(editorWaitMs * 0.8)) });
        if (!editorReady) return { ok: false, reason: `Could not find the ${svc.name} input box — the site may be slow or changed. Edit ${path.basename(this.recipesFile)}.`, service: svc.name };
      }

      // ---- 2. CAPTCHA gate (pre-send: elements + text markers) --------------------
      let captchaHit = parseJs(await wc.executeJavaScript(askJs(captchaPreJs), true), null);
      if (captchaHit && visible) {
        // human-in-the-loop: the window pops in front, the chat says exactly what to do,
        // and the wait is patient — Ket NEVER tries to bypass a CAPTCHA itself
        onUserNotify?.(`CAPTCHA detected on ${svc.name} — please solve to continue. The window is open in front of you; Ket resumes automatically once it is solved.`);
        await this.popAndWait(win, wc, captchaProbeJs, "captcha", captchaWaitMs);
        // the challenge may have refreshed the page — the editor must be back
        if (!(await this.waitForEditor(wc, svc, { timeoutMs: editorWaitMs }))) {
          await loadWithTimeout(win, svc.url); await sleep(1200);
          if (!(await this.waitForEditor(wc, svc, { timeoutMs: Math.max(2000, Math.round(editorWaitMs * 0.8)) }))) return { ok: false, captcha: true, service: svc.name, reason: `${svc.name} still shows a CAPTCHA (${captchaHit.hit}) Ket cannot solve. Use web_login to open the window and solve it yourself.` };
        }
      } else if (captchaHit && !visible) {
        return { ok: false, captcha: true, service: svc.name, reason: `${svc.name} hit a CAPTCHA/bot check (${captchaHit.hit}) — Ket needs you to solve it. Use web_login to open the window.` };
      }

      // ---- 3. login gate (selectors + per-service text hints) --------------------
      const loginHit = await wc.executeJavaScript(askJs(`(async () => {
        for (const sel of ${JSON.stringify(svc.loginHints ?? [])}) { const el = document.querySelector(sel); if (el && el.offsetParent !== null) return sel; }
        const t = document.body ? document.body.innerText : "";
        const texts = ${JSON.stringify(svc.loginTexts ?? null)};
        if (texts && texts.length && texts.every((x) => t.slice(0, 900).includes(x))) return "text-match";
        return /sign in to continue|log in to continue/i.test(t.slice(0, 3000)) ? "text-match" : null;
      })()`), true).then((r) => parseJs(r));
      if (loginHit) {
        if (!visible) return { ok: false, needsLogin: true, service: svc.name, reason: `${svc.name} wants a login — Ket opened the window; sign in once and it will drive silently afterwards.` };
        onUserNotify?.(`Sign-in needed on ${svc.name} — the window is open in front of you. Sign in once; Ket continues automatically.`);
        await this.popAndWait(win, wc, `(async () => {
          for (const sel of ${JSON.stringify(svc.loginHints ?? [])}) { const el = document.querySelector(sel); if (el && el.offsetParent !== null) return true; }
          const t = document.body ? document.body.innerText.slice(0, 900) : "";
          const texts = ${JSON.stringify(svc.loginTexts ?? null)};
          if (texts && texts.length && texts.every((x) => t.includes(x))) return true;
          return false;
        })()`, "login", loginWaitMs);
        // fresh chat with the session now logged in
        await loadWithTimeout(win, svc.url);
        await sleep(2500);
        if (!(await this.waitForEditor(wc, svc, { timeoutMs: editorWaitMs }))) return { ok: false, reason: `Could not find the ${svc.name} input box after login.`, service: svc.name };
      }

      // ---- 3b. REAL file uploads (V5.14.5) — the file goes in FIRST, like a person ----
      let up_attached = [];
      // PATCH 34 Job B - ChatGPT gets PDFs as extracted text only (the prompt carries the
      // text): images still upload, other non-image files are unchanged. A skipped PDF is
      // NOT a failure - it must never land in attachFailed.
      let uploadList = uploadFiles;
      if (svc.id === "chatgpt") {
        const pdfs = uploadFiles.filter((f) => /pdf/i.test(String(f?.mime ?? "")) || /\.pdf$/i.test(String(f?.name ?? "")));
        if (pdfs.length) {
          uploadList = uploadFiles.filter((f) => !pdfs.includes(f));
          for (const f of pdfs) this.ketLog("UPLOAD skipped pdf=" + f.name + " text-only");
        }
      }
      if (uploadList.length) {
        const up = await this.uploadAttachments(wc, svc, uploadList, { onNote: onUserNotify, stale, confirmMs: attachConfirmMs, uploadMs: attachUploadMs });
        if (up.stopped) return { ok: false, reason: "superseded by a newer consult", service: svc.name };
        up_attached = up.attached;
        for (const f of up.failed) attachFailed.push(f);
      }
      // PATCH 34 Job B: for ChatGPT with a PDF that had no extractable text, fail loudly
      // BEFORE typing (we cannot help with a scanned PDF). The prompt text below.
      if (svc.id === "chatgpt") {
        for (const f of uploadFiles) {
          if ((/pdf/i.test(String(f?.mime ?? "")) || /\.pdf$/i.test(String(f?.name ?? ""))) && f.textError && !f.text) {
            this.ketLog("PDF-TEXT-FAIL name=" + f.name + " error=" + f.textError);
            return { ok: false, reason: "ChatGPT (web): the PDF has no readable text (scanned?), nothing was sent", service: svc.name, answer: "" };
          }
        }
      }

      // V5.14.17 fresh chat per text ask: a reused page that already holds an answer made Send fail 3 of 3 (Gemini /app); a fresh page sends every time
      if (!uploadFiles.length && !wantMedia) {
if (resumeActive) {
const settled = await require("./settle.cjs").waitSettled(async () => { const rr = await wc.executeJavaScript(askJs(`(async () => { for (const sel of ${JSON.stringify(svc.responses)}) { const n = document.querySelectorAll(sel).length; if (n) return { n }; } return { n: 0 }; })()`), true).then((x) => parseJs(x, { n: 0 })); return (rr && rr.n) || 0; }, { sleep, minCount: 1, intervalMs: 150, stableReads: 2 });
this.ketLog("SETTLE n=" + settled.n + " ms=" + settled.ms + " stable=" + settled.stable);
}
        const oldInfo = await wc.executeJavaScript(askJs(`(async () => { for (const sel of ${JSON.stringify(svc.responses)}) { const n = document.querySelectorAll(sel).length; if (n) return { n }; } return { n: 0 }; })()`), true).then((r) => parseJs(r, { n: 0 }));
        const nOld = (oldInfo && oldInfo.n) || 0;
        this.ketLog("REUSE-CHECK oldAnswers=" + nOld);
        if (nOld > 0 && !resumeActive) {
          await loadWithTimeout(win, svc.url);
          await sleep(1500);
          const back = await this.waitForEditor(wc, svc, { timeoutMs: editorWaitMs });
          this.ketLog("REUSE-RELOAD done editorBack=" + back);
        }
      }
      // ---- 4. baseline: existing answer blocks + page text (read only the NEW answer)
      const base = await wc.executeJavaScript(askJs(`(async () => {
        const sels = ${JSON.stringify(svc.responses)};
        for (const sel of sels) {
          const all = document.querySelectorAll(sel);
          if (all.length) return { n: all.length, lastText: (all[all.length - 1].innerText || "").trim().slice(0, 400) };
        }
        return { n: 0, lastText: "" };
      })()`), true).then((r) => parseJs(r, { n: 0, lastText: "" }));
      const before = base.n;
      const beforeLastText = base.lastText;
      // V5.14.9: copyReadAnswer counts <model-response> elements. The baseline above is the
      // first svc.responses selector, which can count something else - comparing the two
      // made a good consult look like "no NEW response". Measure the same thing here.
      let beforeCopy = before;
      try {
        const mrBase = await wc.executeJavaScript(askJs(`(async () => ({ n: document.querySelectorAll("model-response").length }))()`), true).then((x) => parseJs(x, { n: 0 }));
        if (mrBase && Number(mrBase.n) > 0) beforeCopy = Number(mrBase.n);
      } catch { beforeCopy = before; }
      const beforeText = await wc.executeJavaScript(askJs(`(async () => document.body ? document.body.innerText : "")()`), true).then((r) => parseJs(r, ""));
      const beforeUrl = (await this.sendState(wc, svc)).url;

      // ---- 5. type (verified) + send (verified) -----------------------------------
      if (stale()) return { ok: false, reason: "superseded by a newer consult", service: svc.name };
      const typed = await this.typeInto(wc, svc, q);
      if (!typed.ok) {
        if (typed.error === "no-editor") return { ok: false, reason: `Could not find the ${svc.name} input box — the site may have changed. Edit ${path.basename(this.recipesFile)}.`, service: svc.name };
        return { ok: false, reason: `${svc.name}: the prompt could not be typed into the input box (typing verification failed).`, service: svc.name };
      }
      const qLen = q.trim().length; this.ketLog("TYPED qLen=" + qLen + " baseAnswers=" + before + " beforeUrl=" + beforeUrl + " typed=" + JSON.stringify(typed).slice(0, 100));
      const captchaVisibleNow = async () => Boolean(parseJs(await wc.executeJavaScript(askJs(captchaProbeJs), true), null));
      // V5.14.6: give Angular/React a beat to swap the mic button into the enabled
      // Send button after the text lands — clicking too early hit the mic button.
      await sleep(450);
      const probeText = q.trim().split(/\r?\n/)[0].slice(0, 40); // V5.14.8: signs that a send really happened
      const countProbe = async () => { try { return parseJs(await wc.executeJavaScript(askJs(`(async () => { const bt = document.body ? document.body.innerText : ""; const probe = ${JSON.stringify(probeText)}; let n = 0; let i = probe ? bt.indexOf(probe) : -1; while (i !== -1) { n += 1; i = bt.indexOf(probe, i + 1); } const stop = [...document.querySelectorAll("button")].some((b) => b.offsetParent !== null && /\bstop\b/i.test(b.getAttribute("aria-label") || "")); return { n, stop }; })()`), true), null); } catch { return null; } };
      const probe0 = await countProbe();
      const probeBase = probe0 ? probe0.n : 99;
      // V5.14.18: how many answer elements exist right now (a NEW one proves a send happened)
      const answerCount = async () => { try { return parseJs(await wc.executeJavaScript(askJs(`(async () => { for (const sel of ${JSON.stringify(svc.responses)}) { const n = document.querySelectorAll(sel).length; if (n) return n; } return 0; })()`), true), 0); } catch { return 0; } };
      const clicked = await this.clickSend(wc, svc); this.ketLog("CLICK send clicked=" + clicked);
      const clickAt = Date.now(); // PATCH 34: reference point for the STREAM first-chunk log
      let sent = false;
      let maybeCaptcha = false;
      this.sentWhy = ""; // V5.14.11: which check decided "the message went out"
      const sentCheck = async () => {
        const st = await this.sendState(wc, svc);
        this.ketLog("CHECK edLen=" + st.edLen + " qLen=" + qLen + " url=" + (st.url === beforeUrl ? "same" : st.url));
        if (st.url !== beforeUrl && st.edLen < Math.max(1, qLen * 0.5)) { this.sentWhy = "url changed"; return true; }
        if (st.url !== beforeUrl) this.ketLog("URL changed but editor still holds the prompt (edLen=" + st.edLen + ") - NOT counted as sent");               // SPA moved to the conversation
        if (st.edLen < Math.max(1, qLen * 0.5)) {
          // V5.14.18 false-"sent" fix: a cleared editor alone is NOT proof of sending
          // (Gemini restores unsent drafts). Require one more signal: a Stop button,
          // the prompt echo appearing again (user bubble), or a new answer element.
          const sig = await countProbe();
          const ansN = await answerCount();
          if (sig && (sig.stop || sig.n > probeBase)) { this.sentWhy = `editor cleared + probe (stop=${sig.stop}, n=${sig.n}, base=${probeBase})`; return true; }
          if (ansN > before) { this.sentWhy = `editor cleared + new answer (n=${ansN}, base=${before})`; return true; }
          this.ketLog("EDITOR CLEARED unconfirmed (no Stop button / prompt echo / new answer) - NOT counted as sent yet");
          return false;
        }
        const sig = await countProbe(); this.ketLog("PROBE stop=" + (sig && sig.stop) + " n=" + (sig && sig.n) + " base=" + probeBase); // V5.14.8: the prompt shown once more on the page, or a Stop button = it went out
        if (sig && (sig.stop || sig.n > probeBase)) { this.sentWhy = `probe (stop=${sig.stop}, n=${sig.n}, base=${probeBase})`; return true; }
        return false;
      };
      sent = await sentCheck();
      for (let i = 0; i < 8 && !sent; i += 1) {
        if (stale()) return { ok: false, reason: "superseded by a newer consult", service: svc.name }; // V5.14.3 retest fix: a zombie stops touching the page
        await sleep(150);
        // a CAPTCHA widget that popped on the send is NOT a failed send — let the poll
        // loop below show it (Z.ai's Aliyun slider pops exactly here)
        if (i % 4 === 3 && (await captchaVisibleNow())) { maybeCaptcha = true; break; }
        if ((i === 3 || i === 6) && !(await sentCheck())) { this.ketLog("CLICK trusted at check " + i); await this.clickSendTrusted(wc, svc); } // V5.14.7: a swallowed first click on a fresh page — click Send again
        sent = await sentCheck();
      }
      if (!sent && !maybeCaptcha) sent = await sentCheck(); // one extra poll after the loop settles
      if (!sent && !maybeCaptcha) {
        if (stale()) return { ok: false, reason: "superseded by a newer consult", service: svc.name }; // a zombie must never press Enter into a newer consult's turn
        this.ketLog("PRESS ENTER fallback (click did nothing)");
        // fallback: Enter on the window — ONLY when the click demonstrably did nothing
        await this.pressEnter(wc);
        for (let i = 0; i < 8 && !sent; i += 1) { if (stale()) return { ok: false, reason: "superseded by a newer consult", service: svc.name }; await sleep(150); sent = await sentCheck(); }
      }
      if (!sent) {
        // still try the poll below — some sites keep the text but stream the answer anyway;
        // but a captcha widget means the poll loop will handle it (pop the window)
        maybeCaptcha = maybeCaptcha || (await captchaVisibleNow());
        if (!maybeCaptcha) {
          const st = await this.sendState(wc, svc);
          if (st.edLen >= qLen * 0.95 && st.url === beforeUrl) { for (let w = 0; w < 6 && !sent; w += 1) { if (stale()) return { ok: false, reason: "superseded by a newer consult", service: svc.name }; await sleep(500); sent = await sentCheck(); } } // V5.14.8: a late send is not a failure
          if (!sent && st.edLen >= qLen * 0.95 && st.url === beforeUrl) {
            await this.debugSnapshot(wc, svc, { clicked, qLen, beforeUrl });
            return { ok: false, reason: `${svc.name}: the message stayed in the input box (send button did not fire).`, service: svc.name };
          }
        }
      }

      this.ketLog("SEND VERDICT sent=" + sent + " maybeCaptcha=" + maybeCaptcha + " why=" + JSON.stringify(this.sentWhy || ""));
      // ---- 6. poll for a stable NEW answer ----------------------------------------
      const sels = JSON.stringify(svc.responses);
      const exclude = JSON.stringify(svc.responseExclude ?? []);
      const deadline = Date.now() + timeoutMs;
      let lastText = "", stable = 0, lastDiff = "";
      let scrapeLogged = false; // V5.14.18: one self-diagnosis line per consult (Task A)
      let copyProbed = false; // V5.14.20 COPYBTN-PROBE guard
      let diffLogged = false;
      let rawLogged = false;
      const pollStart = Date.now(); // V5.14.19: selectors are re-probed on EVERY tick; the body-diff fallback waits 30 s
      const SELECTOR_GRACE_MS = 3000;
      const GEMINI_NO_ANSWER_MS = 45000; // V5.14.21 PATCH 8 - Gemini only: fail loud if no NEW answer element and no stop button ever show
      let sawActivity = false; // V5.14.21 PATCH 8 - true once a NEW answer element or a visible stop button was seen
      let sawStop = false;
      let streamedText = "";
      // PATCH 34 - streaming for ChatGPT: the full cleaned text is emitted on every tick
      // it changed, with REPLACE semantics (a chunk may differ from the last one; the
      // renderer replaces the streamed span). No starts-with rule, never silent after a
      // mismatch. Other services emit nothing. Stability counting is untouched.
      const webStream = svc.id === "chatgpt" && typeof onChunk === "function";
      let streamChunks = 0;
      let streamBranch = "";
      const streamEmit = (liveClean, branch) => {
        if (!webStream || !liveClean || liveClean.length < 2) return;
        streamChunks += 1;
        streamBranch = branch;
        if (streamChunks === 1) this.ketLog("STREAM first chunk at=" + (Date.now() - clickAt) + " ms since click");
        else this.ketLog("STREAM chunks=" + streamChunks + " branch=" + branch);
        try { onChunk({ full: liveClean, service: svc.name }); } catch { /* ignore UI listener errors */ }
      };
let mmLogged = false;
      let watchdogLogged = false; // Hermes upgrade: 5s first-chunk watchdog for ChatGPT web streaming
      while (Date.now() < deadline) {
        if (stale()) return { ok: false, reason: "superseded by a newer consult", service: svc.name };
        await sleep(220);
        if (webStream && !watchdogLogged && streamChunks === 0 && Date.now() - clickAt >= 5000) {
          watchdogLogged = true;
          this.ketLog("STREAM-WATCHDOG no first chunk yet at=" + (Date.now() - clickAt) + " ms since click - page still generating; first text flushes as soon as it appears");
        }
        const res = await wc.executeJavaScript(askJs(`(async () => {
          const sels = ${sels};
          const exclude = ${exclude};
          ${FENCE_FN_SRC}
          ${DOMMD_FN_SRC}
          const before = ${JSON.stringify(before)};
          const baseLast = ${JSON.stringify(beforeLastText)};
          const extract = (el) => {
            // PATCH 13: detached clone.innerText loses block newlines - read live element
            // directly when no exclusions are needed (exclude is an empty array).
            if (exclude.length === 0) {
              let full = (el.innerText || "").trim();
              // PATCH 14 - wrap each CodeMirror block (.cm-content) as a fenced block; on any mismatch leave text unchanged
              try {
                const FENCE = String.fromCharCode(96).repeat(3);
                const NL = String.fromCharCode(10);
                let from = 0;
                // PATCH 15 - fence all code boxes: wrapper first, CodeMirror (.cm-content) fallback
                const wraps = [...el.querySelectorAll('[data-code-block="true"]')];
                let blocks = [];
                if (wraps.length) {
                  blocks = wraps.map(function (w) { const k = w.children; const two = k.length >= 2; return { whole: w.innerText || "", header: two ? (k[0].innerText || "") : "", body: two ? (k[k.length - 1].innerText || "") : (w.innerText || "") }; });
                } else {
                  blocks = [...el.querySelectorAll(".cm-content")].map(function (cm) { return { whole: "", header: "", body: cm.innerText || "" }; });
                }
                full = fenceCodeBlocks(full, blocks);
                // PATCH 16 - rebuild headings, bold, lists, inline code and tables as markdown; falls back to the text above if the rebuild looks wrong
                let md = "";
                try { md = domToMarkdown(el, function (w) { const k = w.children; const two = k.length >= 2; return fenceCodeBlocks(w.innerText || "", [{ whole: w.innerText || "", header: two ? (k[0].innerText || "") : "", body: two ? (k[k.length - 1].innerText || "") : (w.innerText || "") }]); }); } catch (e2) { md = ""; }
                if (md.trim().length >= full.trim().length * 0.6) full = md;
              } catch (e) { /* keep plain text */ }
              return full;
            }
            const clone = el.cloneNode(true);
            for (const ex of exclude) { for (const n of clone.querySelectorAll(ex)) n.remove(); }
            return (clone.innerText || el.innerText || "").trim();
          };
          let selHit = { n: 0, text: "" };
          const selCounts = {};
          for (const sel of sels) {
            const all = document.querySelectorAll(sel);
            selCounts[sel] = all.length;
            if (!all.length) continue;
            const last = all[all.length - 1];
            const txt = extract(last);
            if (all.length > before || (all.length === before && txt && txt.slice(0, 400) !== baseLast)) {
              // V5.14.18 self-diagnosis: the DOM parent chain around the matched answer
              // element (so a miss can be diagnosed from ket-send.log alone)
              const chain = [];
              let node = last;
              for (let d = 0; d < 6 && node && node !== document.body; d += 1) {
                const cls = typeof node.className === "string" && node.className ? "." + node.className.trim().split(/\s+/).slice(0, 3).join(".") : "";
                chain.push(node.tagName.toLowerCase() + cls + (node.id ? "#" + node.id : ""));
                node = node.parentElement;
              }
              selHit = { n: all.length, text: txt, chain, sel }; break;
            }
            selHit = selHit.n ? selHit : { n: all.length, text: "" };
          }
          const captchaEl = document.querySelector(${JSON.stringify(CAPTCHA_EL[5])}) || document.querySelector(${JSON.stringify(CAPTCHA_EL[0])});
          const captchaVisible = Boolean(captchaEl && captchaEl.offsetParent !== null)
            || Array.from(document.querySelectorAll("[class*='captcha']")).some((e) => e.offsetParent !== null);
          // V5.14.19: a visible Stop button means the answer is still streaming
          const stop = [...document.querySelectorAll("button")].some((b) => b.offsetParent !== null && /\bstop\b/i.test((b.getAttribute("aria-label") || "") + " " + (b.innerText || "")));
          return { ...selHit, selCounts, stop, body: document.body ? document.body.innerText : "", captcha: captchaVisible };
        })()`), true).then((r) => parseJs(r, {}));
        if (!res) continue;
        if (res.stop === true || res.n > before || res.text) sawActivity = true; // V5.14.21 PATCH 8: NEW element (n > before) or new text or stop. NOT res.n > 0, that counts OLD answers.

        // Z.ai fires an Aliyun slider right after the send: pop the window, wait for the
        // user, then re-send if the prompt never left the box.
        if (res.captcha) {
          if (!visible) return { ok: false, captcha: true, service: svc.name, reason: `${svc.name} is asking a CAPTCHA (slider/puzzle) — Ket needs you to solve it. Use web_login to open the window.` };
          onUserNotify?.(`CAPTCHA detected on ${svc.name} — please solve to continue. The window is open in front of you; Ket resumes automatically once it is solved.`);
          await this.popAndWait(win, wc, captchaProbeJs, "captcha", captchaWaitMs);
          if (!(await this.waitForEditor(wc, svc, { timeoutMs: 10000 }))) {
            await loadWithTimeout(win, svc.url); await sleep(1200);
            await this.waitForEditor(wc, svc, { timeoutMs: 10000 });
          }
          const st = await this.sendState(wc, svc);
          if (st.edLen >= qLen * 0.95) { // nothing was sent — click again once
            if (!(await this.clickSend(wc, svc))) await this.pressEnter(wc);
          }
          await sleep(1500);
          continue;
        }

        // V5.14.19: a Stop button still up = the answer is streaming, never final yet
        if (res.stop) {
          sawStop = true;
          stable = 0;
          if (onChunk && res.n > 0 && res.text) {
            const liveCore = extractAnswerCore(res.text, question);
            const liveClean = liveCore ? cleanAnswer(liveCore, question) : "";
            const liveGen = /^(Queued|Generating|Processing|Thinking|Loading|正在|思考)/i.test((liveClean.split("\n")[0] ?? ""));
if (liveClean.length > streamedText.length && streamedText.length > 0 && !liveClean.startsWith(streamedText) && !mmLogged) { mmLogged = true; let k = 0; while (k < streamedText.length && streamedText[k] === liveClean[k]) k += 1; this.ketLog("STREAM-MISMATCH at=" + k + " streamedLen=" + streamedText.length + " had=" + JSON.stringify(streamedText.slice(Math.max(0, k - 20), k + 30)) + " now=" + JSON.stringify(liveClean.slice(Math.max(0, k - 20), k + 30))); }
            // PATCH 34: replace semantics - emit whenever the cleaned text changed, even
            // when it does not start with what was already sent (a fence changes the prefix)
            if (!liveGen && streamShouldEmit(streamedText, liveClean)) {
              streamedText = liveClean;
              streamEmit(liveClean, "stop");
            }
          }
          continue;
        }
        const elapsed = Date.now() - pollStart;
        // V5.14.21 PATCH 8 (Gemini only): nothing new and no stop button for the whole threshold -> fail loud
        if (/gemini/i.test(String(svc.id ?? "") + " " + String(svc.name ?? ""))) {
          const noAnsMs = this.geminiNoAnswerMs ?? GEMINI_NO_ANSWER_MS;
          if (!sawActivity && !res.captcha && elapsed >= noAnsMs) {
            this.ketLog("GEMINI-FAIL no-answer elapsedMs=" + elapsed + " sawActivity=" + sawActivity + " threshold=" + noAnsMs + " n=" + res.n + " before=" + before);
            return { ok: false, reason: "Web AI failed: Gemini did not start answering, try again", service: svc.name };
          }
        }
        let text = "";
        const selCore = res.n > 0 && res.text ? extractAnswerCore(res.text, question) : "";
        if (res.n > 0 && res.text && !selCore && isQuestionEcho(res.text, question)) {
          this.ketLog("ECHO answer: captured element is mostly the question, failing");
          return { ok: false, echo: true, reason: `${svc.name} (web): the captured reply only repeated the question — no new answer was returned.`, service: svc.name };
        }
        if (selCore) {
          // V5.14.18: the last matching element is preferred (all[all.length - 1] in the
          // probe) and the text went through the marker/noise extraction — chrome never
          // survives from this path.
          text = selCore;
          if (!scrapeLogged) {
            scrapeLogged = true;
            this.ketLog("SCRAPE-PROBE selector-hit elapsedMs=" + elapsed + " sel=" + JSON.stringify(res.sel ?? "") + " selCounts=" + JSON.stringify(res.selCounts ?? {}) + " chain=" + JSON.stringify(res.chain ?? []) + " first=" + JSON.stringify(text.slice(0, 80)));
          }
        } else if (!(elapsed < SELECTOR_GRACE_MS) && res.body && res.body !== beforeText) {
          if (!diffLogged) {
            diffLogged = true;
            this.ketLog("SCRAPE-PROBE fallback-body-diff elapsedMs=" + elapsed + " selCounts=" + JSON.stringify(res.selCounts ?? {}));
          }
          // sites insert the answer ANYWHERE in the DOM (z.ai puts it before the user
          // bubble) — extract the added middle via common prefix/suffix
          const b = beforeText, n = res.body;
          let p = 0; const minL = Math.min(b.length, n.length);
          while (p < minL && b[p] === n[p]) p += 1;
          let s = 0; while (s < minL - p && b[b.length - 1 - s] === n[n.length - 1 - s]) s += 1;
          const rawDiff = n.slice(p, n.length - s).trim();
          // V5.14.19: cut at the LAST prompt-echo line, drop chrome lines, marker extraction
          const diff = extractFromDiff(rawDiff, question);
          if (!diff && isQuestionEcho(rawDiff, question)) {
            this.ketLog("ECHO answer: body diff is mostly the question, failing");
            return { ok: false, echo: true, reason: `${svc.name} (web): the captured reply only repeated the question — no new answer was returned.`, service: svc.name };
          }
          if (!rawLogged) { rawLogged = true; this.ketLog("DIFF-RAW first=" + JSON.stringify(rawDiff.slice(0, 120)) + " last=" + JSON.stringify(rawDiff.slice(-120)) + " cleaned=" + JSON.stringify(diff.slice(0, 80))); }
          if (diff.length > 1) text = diff;
        }
        if (text) {
          // transient markers mean the answer is still coming — don't return yet
          const generating = /^(Queued|Generating|Processing|Thinking|Loading|正在|思考)/i.test(text.split("\n")[0] ?? "");
          if (generating) { stable = 0; lastDiff = text; continue; }
          if (onChunk) {
            const liveClean = cleanAnswer(text, question);
            // PATCH 34: replace semantics - emit whenever the cleaned text changed
            if (streamShouldEmit(streamedText, liveClean)) {
              streamedText = liveClean;
              streamEmit(liveClean, "nostop");
            }
          }
          const reqStable = (res && res.stop) ? 8 : 3;
          if (text === lastDiff) {
            stable += 1;
            if (stable >= reqStable) {
              // V5.14.18 (false "sent" fix): before ANY answer is returned, the editor must
              // NOT still hold the prompt. Gemini restores an unsent draft — "editor
              // cleared" alone was counted as sent while the prompt sat back in the box,
              // and the editor text leaked out as the "answer".
              const edNow = await this.sendState(wc, svc);
              if (edNow.edLen >= Math.max(1, qLen * 0.8)) {
                this.ketLog("ANSWER-BLOCK editor holds the prompt (edLen=" + edNow.edLen + " qLen=" + qLen + ") - re-clicking Send once");
                if (!(await this.clickSend(wc, svc))) await this.pressEnter(wc);
                await sleep(2000);
                const edAfter = await this.sendState(wc, svc);
                if (edAfter.edLen >= Math.max(1, qLen * 0.8)) {
                  return { ok: false, reason: `${svc.name}: the message did not go through (the prompt stayed in the editor). Nothing was sent.`, service: svc.name };
                }
                stable = 0; lastDiff = ""; continue; // rescan — the real new answer comes next
              }
              // V5.14.20 COPYBTN-PROBE (LOG ONLY, Gemini only): list Copy-button candidates in the LAST response
              if (!copyProbed && /gemini/i.test(String(svc.id ?? "") + " " + String(svc.name ?? ""))) {
                copyProbed = true;
                let probeTimer = null;
                try {
                  const probeJs = `(async () => {
                    const sels = ${sels};
                    const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden"; };
                    let last = null, usedSel = "";
                    for (const sel of sels) { const all = document.querySelectorAll(sel); if (all.length) { last = all[all.length - 1]; usedSel = sel; break; } }
                    if (!last) { const mr = document.querySelectorAll("model-response"); if (mr.length) { last = mr[mr.length - 1]; usedSel = "model-response"; } }
                    const out = { docHasFocus: document.hasFocus(), usedSel, rootFound: false, widened: false, count: 0, items: [], buttons: [] };
                    if (!last) return JSON.stringify(out);
                    let root = last.closest("model-response, conversation-turn, .conversation-container") || last;
                    out.rootFound = true; out.rootTag = root.tagName.toLowerCase(); out.lastTag = last.tagName.toLowerCase();
                    const re = /copy/i;
                    const scan = (r) => {
                      const seen = new Set();
                      r.querySelectorAll("button, [role=button], [mattooltip], [aria-label], [title], [data-test-id]").forEach((e) => {
                        const a = e.getAttribute("aria-label") || "", t = e.getAttribute("mattooltip") || e.getAttribute("title") || "", d = e.getAttribute("data-test-id") || "";
                        if (e.tagName === "BUTTON" && out.buttons.length < 25) out.buttons.push((a || t || d || "(no label)").slice(0, 40));
                        if (!(re.test(a) || re.test(t) || re.test(d)) || seen.has(e) || out.items.length >= 8) return;
                        seen.add(e);
                        const rc = e.getBoundingClientRect();
                        out.items.push({ tag: e.tagName.toLowerCase(), aria: a, testId: d, tip: t, cls: String((e.className && e.className.toString()) || "").slice(0, 80), inCodeBlock: !!e.closest("code-block, pre"), visible: vis(e), rect: [Math.round(rc.x), Math.round(rc.y), Math.round(rc.width), Math.round(rc.height)], html: e.outerHTML.slice(0, 300) });
                      });
                    };
                    scan(root);
                    if (!out.items.length && root.parentElement) { out.widened = true; out.buttons = []; scan(root.parentElement); }
                    out.count = out.items.length;
                    return JSON.stringify(out);
                  })()`;
                  const raw = await Promise.race([
                    wc.executeJavaScript(askJs(probeJs), true),
                    new Promise((resolve) => { probeTimer = setTimeout(() => resolve('{"error":"probe timeout"}'), 3000); }),
                  ]);
                  const foc = {
                    wcFocused: typeof wc.isFocused === "function" ? wc.isFocused() : "n/a",
                    winFocused: typeof win.isFocused === "function" ? win.isFocused() : "n/a",
                    winVisible: typeof win.isVisible === "function" ? win.isVisible() : "n/a",
                  };
                  this.ketLog("COPYBTN-PROBE " + JSON.stringify(foc) + " " + (typeof raw === "string" ? raw : JSON.stringify(raw)));
                } catch (e) {
                  try { this.ketLog("COPYBTN-PROBE error " + String(e && e.message)); } catch { /* never block the ask */ }
                } finally { if (probeTimer) clearTimeout(probeTimer); }
              }
              // V5.14.21 COPY-READ (Gemini only): the answer is fetched via Gemini's own
              // Copy button + the main-process clipboard — the page text in `text` is
              // NOT used on this path. Any failure is loud (no scraper fallback here).
              if (/gemini/i.test(String(svc.id ?? "") + " " + String(svc.name ?? ""))) {
                // PATCH 11: Gemini can show "Analyzing" or a code execution block for 70-155 s
                // before the plain Copy button appears, so the wait may run up to maxWait - but
                // never past the poll deadline minus a reserve for the click itself. The
                // copyBtnWaitMs test override still wins.
                const maxWait = this.copyBtnMaxMs ?? 180000;
                const reserve = this.copyBtnReserveMs ?? 15000;
                const floorWait = this.copyBtnFloorMs ?? 10000;
                const left = deadline - Date.now();
                const computedWait = Math.max(floorWait, Math.min(maxWait, left - reserve));
                const cr = await this.copyReadAnswer(win, wc, svc, { sels, baseline: beforeCopy, btnWaitMs: this.copyBtnWaitMs ?? computedWait });
                if (cr.ok) {
                  // PATCH 33 / V5.14.9 - never hand back the previous answer of the same chat
                  // as if it were new. This guard used to sit under `svc.id === "chatgpt"`
                  // inside a Gemini-only branch, so it never ran. The key carries the service id
                  // so it cannot clash with the other branch below.
                  {
                    let k = String(svc.id ?? svc.name ?? "");
                    try { k += "|" + wc.getURL(); } catch { /* window gone */ }
                    if (!this.lastAnswerByChat) this.lastAnswerByChat = new Map();
                    if (isStaleAnswer(cr.text, beforeLastText, this.lastAnswerByChat.get(k))) {
                      this.ketLog("STALE answer: reply equals the previous answer, failing loudly");
                      return { ok: false, reason: `${svc.name} (web): the new reply had no new text (it may be an image or a limit message) - nothing new was returned, try again`, service: svc.name };
                    }
                    if (isQuestionEcho(cr.text, question)) {
                      this.ketLog("ECHO answer: copied text is mostly the question, failing");
                      return { ok: false, echo: true, reason: `${svc.name} (web): the captured reply only repeated the question — no new answer was returned.`, service: svc.name };
                    }
                    this.lastAnswerByChat.set(k, cr.text);
                  }
                  return {
                    ok: true, answer: cr.text, service: svc.name, // copied text UNMODIFIED: never cleaned, never truncated (maxAnswerChars does not apply here)
                    ...(uploadFiles.length || attachFailed.length ? { attached: up_attached, attachFailed } : {}),
                  };
                }
                return { ok: false, reason: `Web AI failed: ${cr.reason}, try again`, service: svc.name };
              }
              if (isQuestionEcho(text, question)) {
                this.ketLog("ECHO answer: captured text is mostly the question, failing");
                return { ok: false, echo: true, reason: `${svc.name} (web): the captured reply only repeated the question — no new answer was returned.`, service: svc.name };
              }
              const cleaned = cleanAnswer(text, question);
              if (cleaned.length > 1 && isQuestionEcho(cleaned, question)) {
                this.ketLog("ECHO answer: cleaned text is mostly the question, failing");
                return { ok: false, echo: true, reason: `${svc.name} (web): the captured reply only repeated the question — no new answer was returned.`, service: svc.name };
              }
              if (cleaned.length > 1) {
                streamedText = cleaned; // PATCH 34: the poll text is the final answer
                // V5.14.5: the media the web AI sends BACK (only when the caller asked)
                let media;
                if (wantMedia) {
                  try { media = (await this.extractMedia(wc, svc)).items; } catch { media = []; }
                }
                // PATCH 33 - never hand back the previous answer of the same chat as if it were new
                if (svc.id === "chatgpt") {
                  let k = "";
                  try { k = wc.getURL(); } catch { /* window gone */ }
                  if (!this.lastAnswerByChat) this.lastAnswerByChat = new Map();
                  if (isStaleAnswer(cleaned, beforeLastText, this.lastAnswerByChat.get(k))) {
                    this.ketLog("STALE answer: reply equals the previous answer, failing loudly");
                    return { ok: false, reason: "ChatGPT (web): the new reply had no new text (it may be an image or a limit message) - nothing new was returned, try again", service: svc.name };
                  }
                  this.lastAnswerByChat.set(k, cleaned);
                }
                // PATCH 34: the final flush emits the final cleaned answer as the last chunk
                // (AFTER the stale guard, so a stale answer never reaches the renderer)
                if (webStream) {
                  this.ketLog("STREAM final");
                  streamEmit(cleaned, "final");
                }
                const answerTruncated = cleaned.length > maxAnswerChars;
                const answer = answerTruncated ? (() => { const m = `\n\n[KET: answer cut at ${maxAnswerChars} chars — ask for a smaller piece]`; return cleaned.slice(0, Math.max(0, maxAnswerChars - m.length)) + m; })() : cleaned;
                return {
                  ok: true, answer, service: svc.name, ...(answerTruncated ? { truncated: true } : {}),
                  ...(uploadFiles.length || attachFailed.length ? { attached: up_attached, attachFailed } : {}),
                  ...(media && media.length ? { media } : {}),
                };
              }
            }
          } else { stable = 0; lastText = text; lastDiff = text; }
        }
      }
      return { ok: false, reason: `${svc.name} did not answer within ${Math.round(timeoutMs / 1000)} s (nothing new, or only page chrome was captured).`, service: svc.name };
    } catch (e) {
      return { ok: false, reason: String(e.message ?? e), service: svc?.name };
    }
  }

  /** Image generation: asks for a picture, waits for the response, extracts the image as a data URL. */
  async askImage(prompt, { serviceId, timeoutMs = 180000, settings, visible = false, loginWaitMs = 240000 } = {}) {
    // V5.14.12: remember the pictures the page ALREADY shows, so an old one is never mistaken for the new result
    let oldImgs = [];
    try {
      if (this.win && !(this.win.isDestroyed && this.win.isDestroyed())) {
        oldImgs = await this.win.webContents.executeJavaScript(askJs(`(async () => Array.from(document.images).map((i) => i.src).filter((s) => s && s.length < 3000))()`), true).then((x) => { try { const v = JSON.parse(x); return Array.isArray(v) ? v : []; } catch { return []; } });
      }
    } catch { oldImgs = []; }
    // V5.14.14: fail fast when Gemini's own page shows an error (e.g. "Too many requests")
    const ERR_SRC = "too many requests|\\(1155\\)|something went wrong|reached your (image )?limit";
    let errHit = false, oldErr = 0;
    const errCount = async () => {
      try {
        const x = await this.win.webContents.executeJavaScript(askJs(`(async () => { const t = document.body ? document.body.innerText : ""; const m = t.match(new RegExp(${JSON.stringify(ERR_SRC)}, "gi")); return m ? m.length : 0; })()`), true);
        const v = JSON.parse(x);
        return typeof v === "number" ? v : 0;
      } catch { return 0; }
    };
    try { if (this.win && !(this.win.isDestroyed && this.win.isDestroyed())) oldErr = await errCount(); } catch { oldErr = 0; }
    let r = await this.ask(`Hi! Could you please generate an image for me? Here's exactly what I'd like it to show: ${prompt}. Please make it look good — thank you so much!`, { serviceId, timeoutMs, settings, visible, loginWaitMs });
    if (!r.ok && r.needsLogin && visible) {
      // login may have completed in the visible window — retry once silently
      r = await this.ask(`Hi! Could you please generate an image for me? Here's exactly what I'd like it to show: ${prompt}. Please make it look good — thank you so much!`, { serviceId, timeoutMs, settings, visible: false, loginWaitMs });
    }
    if (!r.ok) return r;
    const svc = this.data.services.find((s) => s.id === (serviceId ?? this.data.services[0].id)) ?? this.data.services[0];
    const win = this.win;
    if (!win) return { ok: false, reason: "consult window gone", service: svc.name };
    // signed-out detection: if Gemini says "you might be signed out", show the window for login
    const answerLow = (r.answer || "").toLowerCase();
    if (/signed out|can't create|not available in your location/i.test(answerLow) && visible) {
      try { win.setBounds({ width: 1100, height: 850 }); win.show(); win.focus(); } catch { /* gone */ }
      const dl = Date.now() + (loginWaitMs ?? 240000);
      while (Date.now() < dl) {
        await sleep(5000);
        const still = await win.webContents.executeJavaScript(askJs(`(async () => {
          const body = document.body ? document.body.innerText.toLowerCase() : "";
          for (const m of ["signed out", "can't create", "not available in your location"]) if (body.includes(m)) return true;
          return false;
        })()`), true).then((x) => { try { return JSON.parse(x) === true; } catch { return true; } });
        if (!still) break;
      }
      try { win.hide(); } catch { /* gone */ }
      // retry with the logged-in session
      const retry = await this.askImage(prompt, { serviceId, timeoutMs, settings, visible: false, loginWaitMs: 0 });
      return retry;
    }
    // V5.14.9 image finder: the picture is NOT inside "model-response .markdown" (that is only the
    // text part), so look through the whole last response turn, then any large image on the page.
    const IMG_PICK = `
      const OLD = ${JSON.stringify(oldImgs)};
      const pickImg = () => {
        const sels = ["model-response", "message-content", ".response-container"].concat(${JSON.stringify(svc.responses)});
        const big = (im) => { const r = im.getBoundingClientRect(); return r.width >= 150 && r.height >= 150 && !!im.src && !OLD.includes(im.src) && !/^data:image\\/svg/i.test(im.src); };
        for (const sel of sels) {
          let all = [];
          try { all = document.querySelectorAll(sel); } catch (e) { all = []; }
          if (!all.length) continue;
          const imgs = Array.from(all[all.length - 1].querySelectorAll("img")).filter(big);
          if (imgs.length) return imgs[imgs.length - 1];
        }
        const any = Array.from(document.querySelectorAll("img")).filter(big);
        return any.length ? any[any.length - 1] : null;
      };`;
    const imgDeadline = Date.now() + 120000; // up to 2 min for image gen
    let srcInfo = { src: null };
    while (Date.now() < imgDeadline) {
      await sleep(1200);
      srcInfo = await win.webContents.executeJavaScript(askJs(`(async () => {
        ${IMG_PICK}
        const im = pickImg();
        if (im && im.complete && im.naturalWidth > 0) return { src: im.src, w: im.naturalWidth, h: im.naturalHeight };
        const seen = Array.from(document.querySelectorAll("img")).slice(0, 12).map((i) => { const r = i.getBoundingClientRect(); return (i.src || "").slice(0, 70) + " " + Math.round(r.width) + "x" + Math.round(r.height) + " in " + (i.parentElement ? i.parentElement.tagName.toLowerCase() : "?"); });
        return { src: null, seen };
      })()`), true).then((x) => { try { return JSON.parse(x); } catch { return { src: null }; } });
      if (srcInfo.src) break;
      if ((await errCount()) > oldErr) { errHit = true; break; }
    }
    if (!srcInfo.src && errHit) {
      let tail = "";
      try {
        tail = await win.webContents.executeJavaScript(askJs(`(async () => { const t = (document.body ? document.body.innerText : "").replace(/\\s+/g, " "); const re = new RegExp(${JSON.stringify(ERR_SRC)}, "gi"); let m, last = null; while ((m = re.exec(t))) last = m; return last ? t.slice(Math.max(0, last.index - 20), last.index + 90) : ""; })()`), true).then((x) => { try { return String(JSON.parse(x) || ""); } catch { return ""; } });
      } catch { tail = ""; }
      const hard = /too many requests|1155|reached your/i.test(tail);
      return { ok: false, rateLimited: hard, service: svc.name, answer: "", reason: `${svc.name} showed this error on its page instead of a picture: "${tail}"` };
    }
    if (!srcInfo.src) {
      // V5.14.10 diagnostics: say what the page and Gemini's reply really were
      let pg = {};
      try { pg = await win.webContents.executeJavaScript(askJs(`(async () => ({ url: location.href, title: document.title, tail: (document.body ? document.body.innerText : "").replace(/\\s+/g, " ").slice(-350) }))()`), true).then((x) => { try { return JSON.parse(x); } catch { return {}; } }); } catch { /* window gone */ }
      return { ok: false, reason: `${svc.name} did not render an image within 2 min. Page: ${pg.url || "?"} | title: "${pg.title || ""}" | extracted reply: "${String(r.answer || "").replace(/\s+/g, " ").slice(0, 200)}" | page text ends: "${pg.tail || ""}" | sent via: ${this.sentWhy || "n/a"} | images seen: ${(srcInfo.seen && srcInfo.seen.length) ? srcInfo.seen.join(" | ") : "none"}`, service: svc.name, answer: r.answer };
    }
    const grabJs = askJs(`(async () => {
      ${IMG_PICK}
      const target = ${JSON.stringify(srcInfo.src)};
      const im = Array.from(document.images).find((i) => i.src === target) || pickImg();
      if (!im) return { error: "image element vanished" };
      try { await im.decode(); } catch (e) { /* already decoded */ }
      try {
        const c = document.createElement("canvas");
        c.width = im.naturalWidth || im.width;
        c.height = im.naturalHeight || im.height;
        c.getContext("2d").drawImage(im, 0, 0);
        const u = c.toDataURL("image/png");
        return { b64: u.split(",")[1], mime: "image/png", how: "canvas" };
      } catch (e1) {
        try {
          const resp = await fetch(im.src, { credentials: "include" });
          const blob = await resp.blob();
          const u = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(blob); });
          return { b64: String(u).split(",")[1], mime: blob.type || "image/png", how: "fetch" };
        } catch (e2) {
          return { error: String((e1 && e1.message) || e1) + " / " + String((e2 && e2.message) || e2), src: im.src };
        }
      }
    })()`);
    let dl = await win.webContents.executeJavaScript(grabJs, true).then((x) => { try { return JSON.parse(x); } catch { return null; } });
    if ((!dl || !dl.b64) && /^https?:/i.test(srcInfo.src)) {
      try {
        const resp = await win.webContents.session.fetch(srcInfo.src);
        if (resp.ok) {
          const buf = Buffer.from(await resp.arrayBuffer());
          dl = { b64: buf.toString("base64"), mime: resp.headers.get("content-type") || "image/png", how: "session" };
        }
      } catch { /* fall through to the error below */ }
    }
    if (!dl || !dl.b64) return { ok: false, reason: `Image found but the download failed${dl && dl.error ? ": " + dl.error : ""}.`, service: svc.name };
    // V5.14.12: backstop - never accept the same bytes as the previous picture
    const imgSig = dl.b64.length + ":" + dl.b64.slice(2000, 2200);
    if (this.lastImgSig === imgSig) return { ok: false, reason: `${svc.name} returned the same picture as the previous request (stale image on the page).`, service: svc.name, answer: r.answer };
    this.lastImgSig = imgSig;
    return { ok: true, dataUrl: `data:${dl.mime};base64,${dl.b64}`, service: svc.name, answer: r.answer };
  }

  /** Shows the window so the user can log in to a service (reuses the consult window). */
  showForLogin(serviceId) {
    const svc = (serviceId ? this.data.services.find((s) => s.id === serviceId) : this.data.services[0]);
    if (!svc) return { ok: false, reason: `No web service with id "${serviceId}".`, service: serviceId };
    let win = null;
    if (this.win && !(this.win.isDestroyed && this.win.isDestroyed())) win = this.win;
    else if (this.makeWindow) { win = this.win = this.makeWindow(); }
    if (!win) return { ok: false };
    try { win.setBounds?.({ width: 1100, height: 800 }); } catch { /* gone */ }
    try { const p = win.loadURL(svc.url); if (p && p.catch) p.catch(() => {}); } catch { /* gone */ }
    try { win.show(); } catch { /* gone */ }
    return { ok: true, service: svc.name };
  }
}

module.exports = { WebConsult, DEFAULT_RECIPES, cleanAnswer, fenceCodeBlocks, domToMarkdown, extractAnswerCore, extractFromDiff, RECIPE_VERSION, consultDeadline, attachBudgetMs, normalizeAttachments, b64Bytes, countAttachChips, pickAttachInput, isStaleAnswer, isQuestionEcho, streamShouldEmit };
