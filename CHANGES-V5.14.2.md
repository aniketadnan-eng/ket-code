# KetCode V5.14.2 — What Was Fixed and Added

Everything in this pack was verified on this machine: `npm install` →
`node scripts/build-renderer.cjs` → `npx vitest run` → `npx electron . --selftest` →
`npx electron . --smoke`, plus 23 NEW regression tests (`test/fix-5-14-2.test.mjs`)
that replay the exact bug scenarios below.

---

## 1. THE MAIN BUG — "I push it to use AI and it just suddenly stops, no reply"

Three separate root causes, all found by reading the live code paths and each one
reproduced by a new regression test:

### 1a. The stall watchdog never actually worked (agent.cjs)
The watchdog aborted its **inner** AbortController when a provider went quiet — but
the provider call was still passed the **outer** signal, so the abort never reached the
fetch. The watchdog has been decorative since it was written. Fixed: the inner signal is
now the one passed to the provider (`signal: inner.signal`).

### 1b. A stall used to look like "the user pressed Stop" (agent.cjs)
When the watchdog aborted, the fetch rejected as `AbortError` and the error surfaced
with `.aborted = true`. `runTurn` saw `.aborted` → marked the turn `stopped` → returned
an EMPTY bot message → the renderer renders nothing. Total silence: no error, no retry,
no fallback. Fixed: only the OUTER signal (the real user Stop) counts as a stop; a stall
is now always a **retryable** error (`.stalled`).

### 1c. A stalling model could be retried forever (agent.cjs)
The "already retried" flag lived on the error object, and each stall created a NEW
error object — so the same model was retried in an infinite loop until the 5-minute
deadline. Fixed: one stall-retry per model (a proper per-entry flag), then the walk
moves to the next model in the fallback list.

### 1d. A hung web-consult froze EVERYTHING (webconsult.cjs)
`win.loadURL()` had no timeout. A slow/hung chat site left the consult promise pending
forever, and `busy` stayed `true` — so **every later consult** returned
"A consult is already running" until the app was restarted. Fixed:
- `loadURL` is hard-bounded (45 s) everywhere;
- the WHOLE `ask()` is wrapped in a deadline — `busy` can now never stick;
- a generation guard: a timed-out zombie ask can never fight a newer one for the window.

### 1e. The composer could stay blocked (main.cjs, src/app.jsx)
A new message on the same session now **aborts the previous turn first** — a stuck
escalation can never block new sends. In the renderer, a turn with no events for 90 s
is auto-stopped, and the old turn's event listener is detached before a new send.

## 2. Voice input didn't work — now it does (voice.cjs, voicemodel.cjs, new)

The offline whisper model is **never bundled in any zip** (it's excluded from source
zips by design), and `locateModel()` only looked in bundled locations — so on a dev
copy `available` was always `false` and every mic click failed with "the offline voice
model is not bundled in this build".

Fixed: the first mic click (or Settings → Voice) now offers a **one-time download**
(about 40 MB from huggingface.co, the exact host the network guard already allowlists
for this). It lands in `%LOCALAPPDATA%\KetCode\models` in the exact layout
transformers.js expects, with progress %, atomic `.part` + rename writes, resumable
(skip already-downloaded files), and a retry. After that voice input works fully
offline. Bonus fixes: `voice.modelConsented` was missing from the settings schema —
consent could never actually be stored (unknown keys are dropped); the transcribe
timeout went 30 s → 60 s (first run on a cold CPU was slower than that); the local
model is now found in `userData/models` FIRST, so it works in dev AND packaged builds.

## 3. Web Help / Self buttons (the composer, next to Plan/Ask/Auto)

Three route buttons in the composer (persisted in settings → `routing.mode`):

- **Auto** (default) — the V5.14 smart routing stays as it is.
- **Web** (WEB HELP) — Ket asks a free web AI FIRST with a crafted, polite,
  self-contained prompt (visible window pops if a login/CAPTCHA is needed). The
  answer rides along as context, your local models verify/fix/act on it and write the
  final reply. If every local model is DOWN, the web answer is delivered directly —
  never silence. Near-infinite free tokens from ChatGPT/Gemini web.
- **Self** — your own models ONLY: every web tool is excluded from the turn
  (web_consult / web_generate_code / web_image / web_login), and the web escalation
  ladder is off. Z Code escalation stays (it's a local agent).

Routine/timetable asks never consult the web AI first (they need Ket's local tools),
and large code-generation still routes to `web_generate_code` in Web mode.

## 4. Crafted, polite, human web-AI prompts (new: webprompt.cjs)

Every prompt Ket pastes into a web chat is now built by `electron/webprompt.cjs` —
self-contained, says "please", reads like a person, and spells out what a great answer
looks like (the "solve me this pdf" problem: a vague ask got a vague answer):

- `craftConsultPrompt` — web_consult and the failure-escalation consult: goal,
  recent conversation recap, context files (secrets scrubbed), "please give me your
  best, complete answer".
- `craftWebHelpPrompt` — the Web Help pre-consult (sub-agent framing with full context).
- `craftCodePrompt` / `craftFixPrompt` — web code generation, wrapped around the exact
  machine-parse contract (TASK SPEC / OUTPUT FILES / path-comment rule / ERROR DIGEST
  are preserved verbatim — the local parser and tests depend on them).
- `craftFixAdvicePrompt` — the "look for a solution" consult: includes the EXACT error
  verbatim and asks for the concrete fix.
- `web_image` asks politely too ("Could you please generate an image…").

## 5. Ket can now open and run applications (tools.cjs — new `open_app` tool)

`open_app` (write-class, so it asks in Ask mode) opens a file/folder with its default
app, a URL in the default browser, or launches an application (with optional args)
detached — with an Electron shell API first and a platform fallback (`start` / `open` /
`xdg-open`). A target that genuinely isn't there reports "not found", never a fake ok.

## 6. Self-healing: see the error → try to fix → log it → look for a solution → ask for help

- **Log it**: every turn, model failure, escalation, fix attempt and voice-model install
  is appended to `%LOCALAPPDATA%\KetCode\ket-events.log` (new `ketlog.cjs`).
- **Try to fix**: when tool actions fail, the existing diagnose+fix round now FIRST asks
  a free web AI about the EXACT error (`craftFixAdvicePrompt`) and hands its advice to
  the local model to fix with (unless the turn is in Self mode).
- **Ask for help with the exact error**: if things still fail, the reply now lists the
  EXACT error(s) verbatim, what was tried, and what to do next — or the error bubble
  (with the Retry button) carries the verbatim provider message. Never a silent or
  vague ending.

## 7. Other fixes found while testing

- `stallSec` setting (default 45 s, clamp 20–120) now drives the stall watchdog.
- The zcode CLI unit test is environment-aware: it runs and passes on a machine with
  ZCode installed (like yours) and SKIPS elsewhere, instead of failing the suite.
- Smoke gate now also asserts the route buttons, the mic and the Web-help status line.

---

## Verification (all run on this machine)

```
node scripts/build-renderer.cjs          # OK
npx vitest run                          # 145 passed | 1 skipped (zcode CLI: runs where ZCode is installed)
npx electron . --selftest               # SELFTEST OK
npx electron . --smoke                  # SMOKE OK
```

Plus a structural UI check: the Auto/Web/Self buttons render next to Plan/Ask/Auto
without overflow, and clicking Web flips the status line to "Ready · Web help".

## Files changed in this pack

```
electron/agent.cjs          — stall fixes (1a-1c), route modes, Web Help step, logging, fix-advice consult
electron/webconsult.cjs     — hard-bounded loads/asks (1d), generation guard, polite image prompt
electron/main.cjs           — abort previous turn, routeMode pass-through, voice download IPC, turn logging
electron/voice.cjs          — userData/models location, refreshModelPath, longer timeout, cleanup
electron/voicemodel.cjs     — NEW: one-time whisper download (resumable, atomic, progress)
electron/webprompt.cjs      — NEW: all crafted web-AI prompts
electron/ketlog.cjs         — NEW: the Ket event log
electron/tools.cjs          — NEW open_app tool, crafted web_consult prompt
electron/webgen.cjs        — code prompts through craftCodePrompt/craftFixPrompt
electron/settings.cjs      — routing.mode, pipeline.stallSec, voice.modelConsented
electron/preload.cjs        — voice.ensureModel + voice.onModelProgress channels
src/app.jsx                 — Auto/Web/Self buttons, mic download flow, stuck-turn unstick, smoke assertions
src/app.css                 — route segment styles
src/settings.jsx            — voice model status + download button with progress
test/fix-5-14-2.test.mjs    — NEW: 23 regression tests for everything above
test/unit.test.mjs          — zcode CLI test is environment-aware
package.json                — 5.14.2
DEBUG-INFO.md / FIX-NOTES.txt / MANIFEST.txt — updated
```
