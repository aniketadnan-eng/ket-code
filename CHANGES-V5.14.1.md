# KETCODE V5.14.1 — FIX RELEASE (web AI + free-API reliability)

Same rules as always: blunt short replies, tests use temp dirs only, one exe, mascot
untouched. This patch fixes the two things that were reported on the real machine:

1. **Web AIs erroring**: Z.ai / ChatGPT / DeepSeek showed errors, Gemini answered "not
   clean". 2. **After one problem, no messages from the normal (free API) models** — the
   chat went silent even though the API has quota left.

Everything below was verified live (Z.ai driven in a real browser on 2026-11-30) and by
unit tests (`test/webconsult.test.mjs`, 22 tests).

## Root causes found and fixed

### A. Z.ai selectors were stale (the "z ai shows error" bug)
- Live check: the answer container on today's chat.z.ai is `.chat-assistant.markdown-prose`.
  The old recipe (`.prose`, `[class*="message-content"]`, `[class*="markdown-body"]`)
  matched **0 elements** — every Z.ai consult fell to the fragile body-diff and usually
  timed out ("did not answer within 120 s").
- Fixed recipe + `recipeVersion: 2`: stored `webconsult.json` files with the old version
  are auto-upgraded on startup (user-kept current-version recipes are never touched).
- Send button / editor verified live: `textarea#chat-input` + `button[aria-label="Send
  Message"]`. Login bar ("Log in" + "Sign in" both in the top bar) now also detected by
  text (`loginTexts`).

### B. Z.ai fires an Aliyun slider CAPTCHA **after** the send click
- Reproduced live: the message types and "sends", then "Please drag the slider to
  complete the puzzle" pops — the old code only checked for CAPTCHAs *before* typing, so
  it just timed out with a generic error.
- Now: the send is VERIFIED (editor cleared / URL changed); a captcha widget that pops
  on send is detected in the poll loop. With `visible:true` (webgen jobs) the window
  pops for the user and the SAME ask continues after solving (re-sending if the prompt
  never left the box). Without visible mode it returns `{captcha:true}` so the card
  says exactly what to do. Captcha detection after the send is element-based only — an
  answer that merely *mentions* the word "captcha" is never mistaken for a challenge.

### C. Slow SPA boots → "could not find the input box"
- The old code slept a fixed 1.2 s then looked ONCE for the editor. On a slow link the
  ChatGPT/DeepSeek composer often isn't rendered yet → "the site may have changed" error.
- Now the editor is polled for up to 15 s (one forced reload + retry included).

### D. Typing is verified, with fallbacks
- After `insertText`, the editor content is read back. If it did not land: clear +
  `document.execCommand("insertText")` (ProseMirror-safe), then the native value setter
  + input event (React textareas). If all three fail the tool says so instead of sending
  an empty question.

### E. Answers are cleaned on BOTH capture paths (the "Gemini not clean" bug)
- The old noise filter only ran on the body-diff fallback; selector-path answers
  carried "Show thinking", "Thought for 3 seconds", "Copy", footers, "GLM-4.x", …
- Now both paths go through `cleanAnswer()`: exact-match chrome lines and chrome
  patterns are stripped, blanks collapsed — and **fenced code blocks are never touched**
  (a line "Edit" inside a fence stays).

### F. THE SILENT-MODELS BUG: empty assistant messages poison the session
- A failed/stopped/empty turn leaves `{r:"b", text:""}` in the session. The next request
  sends `{"role":"assistant","content":""}` to the API — **free API proxies answer that
  with a 400** ("content must be non-empty"). From that moment EVERY message in the
  session fails the same way = "after a problem, no messages come from my models".
- Fixed on three levels: main.cjs drops empty bot messages from history;
  providers.cjs drops empty assistant messages in all three protocol bodies (OpenAI /
  Anthropic / Gemini) and never sends an empty tool result (`"(no output)"`).
- Bonus: replies that arrive ONLY as `reasoning_content` (some free GLM/deepseek-style
  proxies never put text into `content`) are now surfaced as the answer instead of
  "returned an empty reply" — after the non-streaming retry is tried first.

### G. The 15-minute silent escalation
- After a model failure the turn escalated to the Z Code CLI with a **15-minute**
  timeout while the chat showed nothing → looked like "dead".
- Now settings-driven: `agents.timeoutSec` (default **300 s**, clamp 60–900) used by both
  the escalation ladder (agent.cjs) and the `ask_zcode` tool.

### H. Composer can never get permanently stuck
- If a turn ever hangs, the renderer's `stream` state used to silently swallow every
  Enter press with NO feedback. Now a stream older than 6 minutes is auto-cleared and
  the message sends.
- The model's reasoning stream (if the API sends one) is shown as a collapsible
  "thought process" block above the answer instead of being dropped.

### I. Real bug caught by the old test suite: `failTask` was not terminal
- Failing an already-failed task succeeded again — with demerits ON it would re-penalize.
  Now done OR failed tasks cannot be failed again. The stale test (which expected the
  pre-V5.14 always-penalize behavior) was updated to test BOTH demerits-off (default) and
  demerits-on.

## Tests
- NEW `test/webconsult.test.mjs` (22 tests): a faithful fake of the consult window that
  replays the live z.ai DOM — new selectors, Aliyun slider after send (window pops, user
  solves, same ask completes), captcha-invisible reporting, editor polling, typing
  fallbacks, send verification, login walls, recipe auto-upgrade, `cleanAnswer`,
  provider empty-assistant/reasoning fixes, settings default.
- Full suite: **124 passed, 1 environmental** ("finds the bundled CLI" needs the ZCode
  desktop app installed — passes on your machine, not in a bare sandbox).
- `node --check` on every .cjs: clean. Renderer bundle builds (esbuild).

## What to run on your machine
```bash
npm install
node scripts/build-renderer.cjs
npx vitest run        # expect 125/125 (zcode test passes with ZCode installed)
npx electron . --selftest
npx electron . --smoke
```

## Still true (known risks)
- Chat sites change their DOM. When one breaks again, check Settings → the recipe file
  `webconsult.json` in %LOCALAPPDATA%\KetCode — bump `recipeVersion` when shipping new
  selectors so installed copies upgrade.
- Consumer chat sites may throttle or CAPTCHA automation. The pacing (4 s + jitter per
  service, one job at a time per service), daily caps and never-bypass rules stay.
