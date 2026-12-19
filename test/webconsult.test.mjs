// KetCode V5.14.1 — web consult driver tests. These encode the REAL failures seen while
// driving the four free web chats (learned 2026-11 on the live sites):
//   - Z.ai's answer container is .chat-assistant.markdown-prose (the old .prose /
//     message-content / markdown-body selectors matched NOTHING — every z.ai consult
//     fell to the fragile body-diff and usually timed out)
//   - Z.ai fires an Aliyun "drag the slider" CAPTCHA right AFTER the send click — the
//     old code only checked for CAPTCHAs before sending, so it timed out with a generic
//     error instead of showing the window for the user
//   - slow SPA boots used to fail with "could not find the input box" after a fixed
//     1.2 s sleep; the editor is now polled for
//   - typing is verified with fallbacks (insertText -> execCommand -> value setter)
// Plus the free-API fixes: empty assistant messages are dropped (a 400-poisoned session
// is the "after one problem no messages come from my models" bug) and reasoning-only
// replies are surfaced instead of shown as empty.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-wc-"));
const req = (m) => require(path.join(appRoot, "electron", m));

// ---- a faithful fake of the consult window -------------------------------------------
// The fake interprets the SAME page scripts the real driver injects (they embed the
// recipe selectors + baselines as literals, which the fake parses back out), so these
// tests fail whenever the recipe selectors stop matching the modelled DOM.
function fakeWindow(scenario) {
  const s = {
    url: scenario.url,
    editorText: "",
    inserted: [],
    shown: 0,
    loads: [],
    probePolls: 0,
    sendClicks: 0,
    solved: false,
    ...scenario,
  };
  const qFrom = (src, re) => {
    const m = String(src).match(re);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
  };
  const t0 = Date.now();
  const editorsPresent = () => (s.editors ?? []).length > 0 && Date.now() - t0 >= (s.editorsAfterMs ?? 0);
  const respondToSelectors = (src) => qFrom(src, /const sels = (\[[^\n]*?\]);/) ?? [];
  // the "send" happened: append the answer as a new response block
  const doSend = () => {
    s.sendClicks += 1;
    if (s.captchaAfterSend && !s.captchaHandled) { s.captcha = true; s.captchaHandled = true; return; }
    s.editorText = "";
    s.url = s.urlAfterSend ?? (s.url.replace(/\/$/, "") + "/c/fresh");
    const sel = s.answerSel;
    s.responseEls[sel] ??= { count: 0, lastText: "" };
    s.responseEls[sel].count += 1;
    s.responseEls[sel].lastText = typeof s.answer === "function" ? s.answer(s.sendClicks) : s.answer;
  };
  const wc = {
    async executeJavaScript(src) {
      const S = String(src);
      if (S.includes("captchaVisible")) { // the answer poll
        const sels = respondToSelectors(S);
        const before = qFrom(S, /const before = (\d+);/) ?? 0;
        const baseLast = qFrom(S, /const baseLast = ("(?:[^"\\]|\\.)*");/) ?? "";
        let hit = { n: 0, text: "" };
        for (const sel of sels) {
          const el = s.responseEls[sel];
          if (!el || !el.count) continue;
          const txt = String(el.lastText ?? "");
          if (el.count > before || (el.count === before && txt && txt.slice(0, 400) !== baseLast)) {
            hit = { n: el.count, text: txt }; break;
          }
          if (!hit.n) hit = { n: el.count, text: "" };
        }
        return JSON.stringify({ ...hit, body: s.body ?? "", captcha: s.captcha === true });
      }
      if (S.includes("verify you are human")) { // pre-send captcha probe (elements + text)
        if (s.captcha === true) return JSON.stringify({ hit: "[class*='captcha']" });
        if ((s.body ?? "").toLowerCase().includes("captcha")) return JSON.stringify({ hit: "captcha" });
        return JSON.stringify(null);
      }
      if (S.includes("elSels")) { // captcha probe (elements only) — used by popAndWait
        s.probePolls += 1;
        if (s.solveAfter && s.probePolls >= s.solveAfter) { s.captcha = false; }
        return JSON.stringify(s.captcha === true ? { hit: "[class*='captcha']" } : null);
      }
      if (S.includes("log in to continue")) { // login gate
        if (s.loginVisible) return JSON.stringify("selector-hit");
        const texts = qFrom(S, /const texts = (\[[^\n]*?\]);/) ?? null;
        const head = (s.body ?? "").slice(0, 900);
        if (texts && texts.length && texts.every((x) => head.includes(x))) return JSON.stringify("text-match");
        return JSON.stringify(null);
      }
      if (S.includes("loginTexts")) { // login wait probe (popAndWait)
        s.probePolls += 1;
        if (s.solveAfter && s.probePolls >= s.solveAfter) { s.loginVisible = false; s.body = s.bodyAfterLogin ?? s.body; }
        return JSON.stringify(s.loginVisible === true);
      }
      if (S.includes('return "wait"')) return JSON.stringify(editorsPresent() ? "ok" : "wait"); // editor wait
      if (S.includes("lastText: (all[all.length - 1]")) { // baseline count
        for (const sel of respondToSelectors(S)) {
          const el = s.responseEls[sel];
          if (el && el.count) return JSON.stringify({ n: el.count, lastText: String(el.lastText ?? "").trim().slice(0, 400) });
        }
        return JSON.stringify({ n: 0, lastText: "" });
      }
      if (S.includes("edLen")) return JSON.stringify({ edLen: String(s.editorText ?? "").trim().length, url: s.url }); // send state
      if (S.includes('el.focus(); el.click();')) return JSON.stringify(editorsPresent() ? "ok" : "no-editor"); // focus editor
      if (S.includes("len: t.trim()")) return JSON.stringify({ len: String(s.editorText ?? "").trim().length }); // typing check
      if (S.includes('document.execCommand("insertText"')) { // typing fallback 1
        const q = qFrom(S, /insertText", false, ((?:"(?:[^"\\]|\\.)*"))\)/);
        if (q != null) s.editorText = q;
        return JSON.stringify("ok");
      }
      if (S.includes("el.constructor.prototype")) { // typing fallback 2 (value setter)
        const q = qFrom(S, /set\? set\.call\(el, ((?:"(?:[^"\\]|\\.)*"))\) : \(el\.value = ((?:"(?:[^"\\]|\\.)*"))\);/) ?? qFrom(S, /el\.value = ((?:"(?:[^"\\]|\\.)*"));/);
        if (q != null) s.editorText = q;
        return JSON.stringify("ok");
      }
      if (S.includes('return "clicked"')) { // send button click
        if ((s.sendButtons ?? []).length && !s.captcha) { doSend(); return JSON.stringify("clicked"); }
        return JSON.stringify("no-button");
      }
      if (S.includes('await (async () => document.body ? document.body.innerText : "")()')) return JSON.stringify(s.body ?? "");
      return JSON.stringify(null);
    },
    insertText(text) { s.inserted.push(String(text).length); if (s.insertTextWorks !== false) s.editorText = String(text); },
    sendInputEvent(ev) { s.lastKey = ev; },
    focus() {},
    getURL: () => s.url,
    url: () => s.url,
  };
  const win = {
    webContents: wc,
    async loadURL(u) { s.loads.push(u); s.url = u; },
    setBounds() {},
    show() { s.shown += 1; },
    hide() { s.hidden = (s.hidden ?? 0) + 1; },
    focus() {},
    isDestroyed: () => false,
    _s: s,
  };
  return win;
}

function makeConsult(scenario, dataDir = tmp()) {
  const { WebConsult } = req("webconsult.cjs");
  const c = new WebConsult(dataDir, { makeWindow: () => fakeWindow(scenario) });
  c.minGapMs = 0;
  return c;
}

const ZAI = { // a SIGNED-IN z.ai home page (no Log in / Sign in bar)
  url: "https://chat.z.ai/",
  editors: ["textarea#chat-input"],
  sendButtons: ["button[aria-label=\"Send Message\"]"],
  answerSel: ".chat-assistant.markdown-prose",
  responseEls: { ".chat-assistant.markdown-prose": { count: 0, lastText: "" } },
  body: "Home\nG\nNew Chat\nFiles\nShare\nSend a Message\nGLM-5.3-Flash\nGenerated by AI. For reference only.",
  answer: "The answer is 42.",
};
const ZAI_GUEST_BODY = "Home\nG\nGuest\nLog in\nZCode\nAPI\nSign in\nCreate anything you can imagine\nSend a Message\nGLM-5.3-Flash";

// ---- the driver ------------------------------------------------------------------------
describe("webconsult driver (z.ai modelled from the live site)", () => {
  it("captures the answer through the NEW .chat-assistant.markdown-prose selector", async () => {
    const c = makeConsult({ ...ZAI });
    const r = await c.ask("what is the answer?", { serviceId: "zai", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r.ok).toBe(true);
    expect(r.answer).toBe("The answer is 42.");
    expect(r.service).toBe("Z.ai (web)");
  }, 30000);

  it("the shipped z.ai recipe really carries the live-verified selectors", () => {
    const { DEFAULT_RECIPES, RECIPE_VERSION } = req("webconsult.cjs");
    expect(RECIPE_VERSION).toBe(3);
    const zai = DEFAULT_RECIPES.find((s) => s.id === "zai");
    expect(zai.responses).toContain(".chat-assistant.markdown-prose");
    expect(zai.editors).toContain("textarea#chat-input");
    expect(zai.sendButtons).toContain('button[aria-label="Send Message"]');
    expect(zai.loginTexts).toEqual(["Log in", "Sign in"]);
  });

  it("an Aliyun slider AFTER the send pops the window, waits for the user and completes", async () => {
    const c = makeConsult({ ...ZAI, captchaAfterSend: true, answer: "After the slider, still fine.", solveAfter: 2 });
    const r = await c.ask("what is the answer?", { serviceId: "zai", visible: true, timeoutMs: 30000, editorWaitMs: 800, loginWaitMs: 15000 });
    expect(r.ok).toBe(true);
    expect(r.answer).toBe("After the slider, still fine.");
    const s = c.win._s;
    expect(s.shown).toBeGreaterThanOrEqual(1); // the window popped for the user
    expect(s.sendClicks).toBe(2);              // re-sent after the slider was solved
  }, 40000);

  it("a post-send CAPTCHA without visible mode is reported as a captcha, not a timeout", async () => {
    const c = makeConsult({ ...ZAI, captchaAfterSend: true });
    const r = await c.ask("what is the answer?", { serviceId: "zai", visible: false, timeoutMs: 15000, editorWaitMs: 800 });
    expect(r.ok).toBe(false);
    expect(r.captcha).toBe(true);
    expect(r.reason).toMatch(/CAPTCHA|slider/i);
  }, 20000);

  it("a pre-send CAPTCHA is caught before typing", async () => {
    const c = makeConsult({ ...ZAI, captcha: true });
    const r = await c.ask("what is the answer?", { serviceId: "zai", visible: false, timeoutMs: 15000, editorWaitMs: 800 });
    expect(r.ok).toBe(false);
    expect(r.captcha).toBe(true);
  }, 20000);

  it("the editor is POLLED for (slow SPA boot) instead of a fixed 1.2 s sleep", async () => {
    const c = makeConsult({ ...ZAI, editorsAfterMs: 2500 }); // editor appears 2.5 s in
    const r = await c.ask("what is the answer?", { serviceId: "zai", timeoutMs: 25000, editorWaitMs: 8000 });
    expect(r.ok).toBe(true);
  }, 40000);

  it("reports 'could not find the input box' when the editor never appears (recipe changed)", async () => {
    const c = makeConsult({ ...ZAI, editors: [] });
    const r = await c.ask("what is the answer?", { serviceId: "zai", timeoutMs: 10000, editorWaitMs: 700 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/could not find the .* input box/i);
  }, 20000);

  it("typing falls back to execCommand when insertText does not land", async () => {
    const c = makeConsult({ ...ZAI, insertTextWorks: false });
    const r = await c.ask("what is the answer?", { serviceId: "zai", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r.ok).toBe(true);
    expect(r.answer).toBe("The answer is 42.");
    expect(c.win._s.inserted.length).toBe(1); // the failed insertText was attempted
  }, 30000);

  it("a login wall without visible mode returns needsLogin (guest chat is not silently driven)", async () => {
    const c = makeConsult({ ...ZAI, loginVisible: true });
    const r = await c.ask("what is the answer?", { serviceId: "zai", visible: false, timeoutMs: 15000, editorWaitMs: 800 });
    expect(r.ok).toBe(false);
    expect(r.needsLogin).toBe(true);
  }, 20000);

  it("z.ai's 'Log in' + 'Sign in' text bar counts as a login wall", async () => {
    const c = makeConsult({ ...ZAI, body: ZAI_GUEST_BODY }); // guest bar = logged out
    // editors present, so it would type — but the loginTexts hit must stop it
    const r = await c.ask("what is the answer?", { serviceId: "zai", visible: false, timeoutMs: 15000, editorWaitMs: 800 });
    expect(r.ok).toBe(false);
    expect(r.needsLogin).toBe(true);
  }, 20000);

  it("the send is VERIFIED: a click that does nothing is reported, not timed out", async () => {
    const c = makeConsult({ ...ZAI, sendButtons: [], answerSel: ".chat-assistant.markdown-prose" });
    const r = await c.ask("what is the answer?", { serviceId: "zai", timeoutMs: 8000, editorWaitMs: 800 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/stayed in the input box|did not answer/i);
  }, 30000);
});

// ---- answer clean-up -------------------------------------------------------------------
describe("webconsult: cleanAnswer", () => {
  const { cleanAnswer } = req("webconsult.cjs");
  it("strips bare UI-chrome lines (exact match only) and collapses blanks", () => {
    const out = cleanAnswer([
      "Thought for 3 seconds", "Show thinking", "", "The answer is 42.", "", "Copy", "Retry", "Share",
      "GLM-5.3-Flash", "Generated by AI. For reference only.", "Thought Process",
    ].join("\n"));
    expect(out).toBe("The answer is 42.");
  });
  it("NEVER strips lines inside code fences", () => {
    const code = "Here is the file:\n```js\n// Edit\nCopy\nRetry\nfunction add(a) { return a; }\n```";
    const out = cleanAnswer(code);
    expect(out).toContain("// Edit");
    expect(out).toContain("Copy");
    expect(out).toContain("function add(a) { return a; }");
  });
  it("does not touch real sentences that contain chrome words", () => {
    expect(cleanAnswer("Edit the config file and retry the build.")).toBe("Edit the config file and retry the build.");
  });
  it("strips an echoed question", () => {
    const q = "Please summarize chapter 4 of my physics book.";
    const out = cleanAnswer(`${q}\n\nChapter 4 covers momentum.`, q);
    expect(out).toBe("Chapter 4 covers momentum.");
  });
});

// ---- echoed answer: the captured reply is mostly the question ---------------------------
describe("webconsult: echoed answer fails and retries once", () => {
  const QUESTION = "Please look at the failing test and explain why the parser returns the wrong value for a nested object argument.";

  it("treats a captured answer that is mostly the question as a failed consult and retries once", async () => {
    const c = makeConsult({
      ...ZAI,
      answer: (n) => (n === 1 ? QUESTION : "The parser fails because the repair step rewrites the nested object before JSON.parse runs."),
    });
    const r = await c.ask(QUESTION, { serviceId: "zai", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r.ok).toBe(true);
    expect(r.answer).toMatch(/repair step/);
    expect(c.win._s.sendClicks).toBe(2);
  }, 30000);

  it("never returns an echoed answer as advice when both attempts echo the question", async () => {
    const c = makeConsult({ ...ZAI, answer: QUESTION });
    const r = await c.ask(QUESTION, { serviceId: "zai", timeoutMs: 20000, editorWaitMs: 800 });
    expect(r.ok).toBe(false);
    expect(r.answer).toBeUndefined();
    expect(r.reason).toMatch(/repeat|question|echo/i);
    expect(c.win._s.sendClicks).toBe(2);
  }, 30000);

  it("isQuestionEcho detects high overlap with the prompt and no new content", () => {
    const { isQuestionEcho } = req("webconsult.cjs");
    expect(typeof isQuestionEcho).toBe("function");
    expect(isQuestionEcho(QUESTION, QUESTION)).toBe(true);
    expect(isQuestionEcho(`${QUESTION}\nCopy`, QUESTION)).toBe(true);
    expect(isQuestionEcho("Use a Map keyed by the argument name, then merge the nested object after parsing.", QUESTION)).toBe(false);
  });
});

// ---- real answers that reuse question words must NOT count as an echo ----------------
describe("webconsult: real answers that reuse question words are not echoes", () => {
  const echo = (a, q) => req("webconsult.cjs").isQuestionEcho(a, q);

  it("does not count a short correct answer that reuses question words as an echo", () => {
    const q = "Is the parser returning the wrong value for a nested object argument?";
    const a = "The parser returns the wrong value for a nested object argument.";
    expect(echo(a, q)).toBe(false);
  });

  it("does not count a code reply that quotes the question first and then adds a long fix as an echo", () => {
    const q = "Why does parseToolArgs fail on a nested object argument?";
    const a = [
      `> ${q}`,
      "",
      "```js",
      "function parseToolArgs(raw, schema) {",
      "  const out = { ...raw };",
      "  for (const [key, val] of Object.entries(out)) {",
      "    const type = schema?.properties?.[key]?.type;",
      "    if (typeof val === 'string' && (type === 'object' || type === 'array')) {",
      "      try { out[key] = JSON.parse(val); } catch { out[key] = val; }",
      "    }",
      "  }",
      "  return out;",
      "}",
      "```",
    ].join("\n");
    expect(echo(a, q)).toBe(false);
  });

  it("does not count a one-line 'yes, because X' answer as an echo", () => {
    const q = "Should we move the repair step before JSON.parse?";
    const a = "Yes, because JSON.parse fails when repairJson runs first.";
    expect(echo(a, q)).toBe(false);
  });
});

// ---- recipe upgrade on disk --------------------------------------------------------------
describe("webconsult: stale stored recipes are upgraded", () => {
  it("replaces a v1 (old-DOM) z.ai recipe with the shipped v2 one", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "webconsult.json"), JSON.stringify({
      services: [{ id: "gemini", name: "Gemini (web)", url: "https://gemini.google.com/app" }, {
        id: "zai", name: "Z.ai (web)", url: "https://chat.z.ai/",
        editors: ["textarea#chat-input"], responses: [".prose", "[class*=\"message-content\"]", "[class*=\"markdown-body\"]"],
      }],
    }), "utf8");
    const { WebConsult, DEFAULT_RECIPES } = req("webconsult.cjs");
    new WebConsult(dir, { makeWindow: null });
    const stored = JSON.parse(fs.readFileSync(path.join(dir, "webconsult.json"), "utf8"));
    const zai = stored.services.find((s) => s.id === "zai");
    expect(zai.responses).toContain(".chat-assistant.markdown-prose");
    expect(zai.recipeVersion).toBe(DEFAULT_RECIPES.find((s) => s.id === "zai").recipeVersion);
    expect(stored.services.find((s) => s.id === "gemini").url).toBe("https://gemini.google.com/app");
  });
  it("keeps a stored recipe the user already has at the current version", () => {
    const dir = tmp();
    const { WebConsult, DEFAULT_RECIPES } = req("webconsult.cjs");
    const mine = { ...DEFAULT_RECIPES.find((s) => s.id === "zai"), url: "https://chat.z.ai/my-mirror" };
    fs.writeFileSync(path.join(dir, "webconsult.json"), JSON.stringify({ services: [mine] }), "utf8");
    new WebConsult(dir, { makeWindow: null });
    const stored = JSON.parse(fs.readFileSync(path.join(dir, "webconsult.json"), "utf8"));
    expect(stored.services.find((s) => s.id === "zai").url).toBe("https://chat.z.ai/my-mirror");
  });
});

// ---- providers: the "silent models" fixes ------------------------------------------------
describe("providers: empty assistant messages + reasoning-only replies", () => {
  const P = req("providers.cjs");
  it("openaiBody DROPS an empty assistant message (free APIs 400 on it)", () => {
    const out = P.openaiBody({ model: "m", messages: [
      { role: "user", text: "hi" },
      { role: "assistant", text: "" },
      { role: "user", text: "again?" },
    ] });
    expect(out.messages.length).toBe(2); // the empty assistant message is GONE
    expect(out.messages.map((m) => m.role)).toEqual(["user", "user"]);
    expect(JSON.stringify(out.messages)).not.toContain('"role":"assistant"');
  });
  it("a tool result with empty text never sends an empty content", () => {
    const out = P.openaiBody({ model: "m", messages: [{ role: "tool", toolCallId: "t1", toolName: "x", text: "" }] });
    expect(out.messages[0].content).toBe("(no output)");
  });
  it("an assistant message WITH tool calls is kept (content null is valid)", () => {
    const out = P.openaiBody({ model: "m", messages: [{ role: "assistant", text: "", toolCalls: [{ id: "c1", name: "x", args: {} }] }] });
    expect(out.messages[0].tool_calls).toBeTruthy();
  });
  it("parseResponse surfaces reasoning_content when content never arrives (free proxies)", () => {
    const out = P.parseResponse("openai", { choices: [{ message: { content: "", reasoning_content: "the real answer" } }] });
    expect(out.text).toBe("the real answer");
    expect(P.parseResponse("openai", { choices: [{ message: { content: "primary" } }] }).text).toBe("primary");
  });
});

// ---- settings schema ----------------------------------------------------------------------
describe("settings schema removes retired controls", () => {
  it("drops legacy agent-escalation settings with no runtime consumer", () => {
    const { defaults, sanitize, DEFAULTS_SPEC } = req("settings.cjs");
    expect(defaults()).not.toHaveProperty("agents");
    const old = sanitize(DEFAULTS_SPEC, { agents: { enabled: true, timeoutSec: 300 }, alerts: { fullscreen: true, preAlertMin: 20, overdueCapMin: 15 }, voice: { modelId: "obsolete" }, window: { startAtLogin: true }, monitor: { workApps: ["editor"] } });
    expect(old).not.toHaveProperty("agents");
    expect(old.alerts).not.toHaveProperty("fullscreen");
    expect(old.alerts).not.toHaveProperty("preAlertMin");
    expect(old.voice).not.toHaveProperty("modelId");
    expect(old.window).not.toHaveProperty("startAtLogin");
    expect(old.monitor).not.toHaveProperty("workApps");
  });
});

// ---- V5.14.18: answer extraction never returns page chrome --------------------------------
describe("webconsult: extractAnswerCore (chrome never survives)", () => {
  const { extractAnswerCore, cleanAnswer } = req("webconsult.cjs");
  it("Gemini whole-page diff: strips header, 'You said' echo, 'Auto', footer", () => {
    const blob = "Conversation with Gemini\nYou said\nHi! Could you please help me with something? what is 8+8\nAuto\n8 + 8 = 16\nGemini is AI and can make mistakes";
    expect(extractAnswerCore(blob, "Hi! Could you please help me with something? what is 8+8")).toBe("8 + 8 = 16");
  });
  it("ChatGPT whole-page diff with sidebar + 'ChatGPT said:' marker", () => {
    const blob = "No projects\nRecents\naniket adnan\nFree\nHi! Could you please help me with something? what is 9+9\nChatGPT said:\n9 + 9 = 18";
    expect(extractAnswerCore(blob, "Hi! Could you please help me with something? what is 9+9")).toBe("9 + 9 = 18");
  });
  it("'ChatGPT said:' on the same line as the answer", () => {
    expect(extractAnswerCore("ChatGPT said: 2 + 2 = 4", "")).toBe("2 + 2 = 4");
  });
  it("uses the LAST said-marker when several appear", () => {
    expect(extractAnswerCore("ChatGPT said:\nwrong draft\nChatGPT said:\nfinal answer", "")).toBe("final answer");
  });
  it("returns '' when only chrome survived (no junk returned)", () => {
    expect(extractAnswerCore("Conversation with Gemini\nAuto\nFree\nRecents", "")).toBe("");
  });
  it("real sentences containing chrome words are kept", () => {
    expect(extractAnswerCore("You can upgrade later. The free tier works fine.", "")).toContain("The free tier works fine.");
  });
  it("cleanAnswer keeps working (regression)", () => {
    expect(cleanAnswer("Edit the config file and retry the build.")).toBe("Edit the config file and retry the build.");
  });
});

// ---- V5.14.19: body-diff fallback hardened (fixtures from the live ket-send.log DIFF-RAW lines) ----
// The parts the log elided with "..." are reconstructed; the visible head/tail text is verbatim.
describe("webconsult: extractFromDiff (fallback after a selector miss)", () => {
  const { extractFromDiff } = req("webconsult.cjs");
  const geminiPrompt = "Hi! Could you please help me with something? I'd really appreciate it.\n\nwhat is 6+6\n\nThank you so much!";
  const chatgptPrompt = "Hi! Could you please help me with something? I'd really appreciate it.\n\nwhat is 9+9\n\nThank you so much!";
  it("Gemini DIFF-RAW: only the answer survives", () => {
    const diff = "Conversation with Gemini\nYou said Hi! Could you please help me with something? I'd really appreciate it.\n\nwhat is 6+6\n\nThank you so much!\n\n\n\nAuto\n6 + 6 = 12\nGemini is AI and can make mistakes, so double-check its responses";
    expect(extractFromDiff(diff, geminiPrompt)).toBe("6 + 6 = 12");
  });
  it("ChatGPT DIFF-RAW: sidebar + double prompt echo + Thinking dropped", () => {
    const diff = "No projects\nRecents\nHi! Could you please help me with something? I'd really appreciate it.\n\nwhat is 9+9\n\nThank you so much!\nChatGPT said:\nHi! Could you please help me with something? I'd really appreciate it.\n\nwhat is 9+9\n\nThank you so much!\nThinking\nThinking\nChatGPT can make mistakes. Check important info.\nChatGPT said:\n18";
    expect(extractFromDiff(diff, chatgptPrompt)).toBe("18");
  });
  it("cuts at the LAST prompt echo, not the first", () => {
    const diff = "No projects\nThank you so much!\nRecents\nThank you so much!\nChatGPT said:\n18";
    expect(extractFromDiff(diff, chatgptPrompt)).toBe("18");
  });
  it("returns '' while only chrome is on the page (caller keeps waiting)", () => {
    expect(extractFromDiff("Conversation with Gemini\nAuto\nThinking\nGemini is AI and can make mistakes, so double-check its responses", geminiPrompt)).toBe("");
    expect(extractFromDiff("", geminiPrompt)).toBe("");
  });
  it("keeps an answer with no prompt echo in the diff", () => {
    expect(extractFromDiff("ChatGPT said:\nParis is the capital of France.", chatgptPrompt)).toBe("Paris is the capital of France.");
  });
});
