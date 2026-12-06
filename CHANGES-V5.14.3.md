# KetCode V5.14.3 — What Was Fixed and Added

This pack applies the **KET MASTER DIRECTIVE v2.0** on top of 5.14.2. Phase 0 (the
silent-stop, voice, route buttons, crafted prompts, open_app) was already fixed and
verified in 5.14.2 — this pack re-verified it and then built everything else:
**Phase 1** notification spam control, **Phase 2** the KeT Study dashboard with the
chalk Blackboard, **Phase 3** one-click safe-state rollback, **Phase 4** the Jarvis
persona + human-paced typing + the CAPTCHA human-in-the-loop protocol, and
**Phase 5** guardrails grounded in how real open-source assistants actually failed.

Everything below was verified on this machine: 3 consecutive full `vitest` runs
(172 passed | 1 skipped each), plus `--selftest` and `--smoke` gates 3 consecutive
times each. New regression tests: `test/phase1-5.test.mjs` (25 tests).

## Retest round — 4 more WEB AI bugs found and fixed

After the pack was "done" it was retested adversarially with a fresh test file
(`test/web-ai-retest.test.mjs`, 15 tests). Four real bugs in the web-AI driver were
found and fixed (all in `electron/webconsult.cjs`, all covered by the new tests):

1. **A window the user CLOSED bricked every future consult.** `ensureWindow` never
   re-created a destroyed window, so after the user closed a popped CAPTCHA/login
   window, every later consult died with "Object has been destroyed" until an app
   restart. Now a destroyed window is re-created transparently.
2. **A user who hit BOTH walls was cut off mid-solve.** The whole-consult deadline
   for a visible run only budgeted `max(login, captcha)` — but one consult can hit
   a login wall FIRST and then a CAPTCHA after the send. The budget now covers both
   human waits in full (invisible runs, which never wait on a wall, stay tight).
3. **A superseded zombie could still press Enter.** A timed-out consult's core kept
   running; with no stale-check in the send-verification path it could fire the
   Enter fallback into the NEWER consult's turn on the same window. The zombie now
   bails at the next check and never touches the page again.
4. **"svc is not defined" masked the real error.** `askCore`'s catch referenced
   `svc` out of scope (it was declared inside the try), so any failure before the
   service was resolved — e.g. a failed page load — surfaced as the nonsense
   "svc is not defined" instead of the REAL error. `svc` is now declared outside
   the try; the real error ("ERR_…", "page load timed out") is reported.

The retest also re-verified: pool crash isolation (a crashing driver is caught,
   cooled down after two preferred hits, rotated around, and recovers after the
   hour), the daily rollover (counters reset, sign-in + verified caps survive), and
   every crafted-prompt contract (polite framing, files + recap, secret scrubbing,
   the exact-error embed, the 24,000-char prompt cap).

After the fixes: 3 more consecutive full `vitest` runs **(187 passed | 1 skipped
(188) each)** plus `--selftest` OK ×3 and `--smoke` OK ×3.

---

## Phase 1 — the notification queue manager (no more spam)

Every user-facing card (alert, task, power, guardian, focus) now flows through ONE
queue (`electron/notify.cjs` — new) with:

- **Rate limiting**: a soft cap per rolling minute (default 6, editable in Settings →
  Alerts). Non-critical cards wait for the cap to clear; **critical cards (strict
  "running now" task cards) bypass the cap** so a class-start is never delayed.
- **Deduplication**: the same key inside a window (default 60 s) is dropped and
  counted — five rapid-fire nags of one overdue task are ONE delivery.
- **Priority tiers**: critical > high > info, delivered in order, never by arrival alone.
- **Burst collapse**: more than 30 pending info cards collapse into a single quiet
  summary ("Held back N duplicate notifications so you are not spammed") — max one
  summary per 5 minutes.
- **Quiet retry with exponential backoff** (`withQuietRetry`): background routine
  work (alert ticks, session purge, routine ticks) retries silently 1s → 2s → 4s
  with every failure logged to `ket-events.log`; only after retries are exhausted
  does the user see ONE card. Never a popup per failure.

## Phase 2 — the "KeT Study" dashboard + the chalk Blackboard (major feature)

Ket Study is no longer just a chat mode. It now has a full command centre:

- **Session & Focus Manager** — Pomodoro (25/5, long break 15 after 4 cycles — all
  editable), live focus/break clock, current topic tracker, and a distraction
  blocker (your blocklist is shown as a stay-out card while a session runs).
- **Knowledge & Material Hub** — notes, PDFs (text extracted offline — see below),
  pastes and pictures, with full-text search, per-material actions (explain it /
  make cards / quiz me — these drive the normal chat with the material attached).
- **Progress & Analytics** — study streak, a 14-day focus-minutes chart, topic
  breakdowns, weak areas ranked by real miss rates, and a 7-day review schedule.
- **Flashcards with spaced repetition** — a SM-2-lite schedule (1/2/4/7/15/30/60
  days); "Got it" promotes a card, "Missed it" resets it to daily and feeds the
  weak-area ranking. Review flow: click the card to flip.
- **The Blackboard** — the chalk-on-blackboard way to ask: a Board button (top bar
  and the dashboard) switches between chat and a dark board with a wooden frame
  where answers get written in chalk (yellow chalk for you, white for Ket).
  **Drop a PDF anywhere on the board** → its text is extracted offline and Ket
  summarises it onto the board. **Drop a picture** → it is pinned to the board and
  sent to your model as an image (your models' image input is used, no upload).
  **Paste or type** → ask normally. Board turns are saved as normal study sessions.
- **Agent tools** (`study_snapshot`, `study_add_material`, `study_add_cards`) —
  "quiz me from my notes" works in plain chat now, and cards/summaries the model
  makes land directly in the dashboard.
- **PDF extraction with zero new dependencies** (`electron/pdftext.cjs` — new):
  pure Node + zlib, handles normal and FlateDecode-compressed PDFs; a scanned
  (image-only) PDF is reported honestly ("paste the text instead") — never garbage.
- **Persistence**: everything lives in `study.json` (atomic writes) and survives
  restarts, refreshes, and app updates — verified by a reload test.

## Phase 3 — instant safe-state rollback & recovery

- **Automatic snapshots** (`electron/safestate.cjs` — new): Ket snapshots its own
  state files (settings, sessions, routine, alerts, study, memory, checkpoints,
  models) once a day at boot, before every risky apply (self-improvement, web
  codegen), and on demand. Last 10 kept, in `safe-states/`.
- **One-click "Rollback to Safe Version"** — a shield button in the sidebar footer
  (always visible), plus a full card in Settings → Data with the snapshot list.
  One click restores the latest verified snapshot; the toast offers "Restart now".
- **Diagnostic capture**: BEFORE restoring, the broken state + the tail of
  `ket-events.log` are copied into `debug/rollback-<time>/` — so what broke is
  never destroyed by the recovery. Verified 3x by deliberately corrupting state
  and rolling back (see `test/phase1-5.test.mjs`).

## Phase 4 — human-like behaviour & CAPTCHA human-in-the-loop

- **Persona**: the system prompt is rewritten — "You are Ket — Aniket's personal
  assistant on his own PC. Sharp, calm, a little dry humour is fine; never stiff
  or robotic." Same hard rules (no fake action claims, no robotic styling).
- **Human-paced typing** (`humanInsert`): short asks type in one insert; a long
  prompt arrives in 3-5 chunks with natural, jittered pauses (120-380 ms), with
  the same typing verification and fallbacks as before.
- **CAPTCHA protocol, exact wording**: the moment a challenge (reCAPTCHA,
  hCaptcha, Cloudflare Turnstile, Aliyun slider, 403/429 walls) is detected —
  before OR after the send — Ket (1) pops the browser window in front,
  (2) writes the exact message into the chat status line: **"CAPTCHA detected on
  <service> — please solve to continue. The window is open in front of you; Ket
  resumes automatically once it is solved."**, and (3) waits patiently (15-minute
  budget) with no hammering. Ket NEVER attempts to bypass a CAPTCHA.
- **A real resume bug found and fixed**: `popAndWait` treated a clean probe
  (`null`) as "still there" (`parseJs(r, true)`), so after you solved a CAPTCHA
  Ket kept waiting out the whole deadline instead of resuming immediately.
  Fixed and regression-tested — a solved challenge now resumes within one 2-second
  poll (the Z.ai slider test went from 23.7 s to 9.7 s for the same scenario).

## Phase 5 — tooling audit + community-researched guardrails

Failure patterns from real open-source assistants, and the guardrails now active
in Ket (each covered by tests in `test/phase1-5.test.mjs`):

1. **Infinite tool loops** — AutoGPT "gets stuck in a loop" (GitHub issue #1994),
   Claude Code issue #59318 (agent repeatedly calls the same tool), r/LangChain
   ("kept calling the same tool forever"). → Ket: `pipeline.maxSteps` (25) +
   `pipeline.rounds` (3) hard caps, the same-failing-tool-twice rule in the system
   prompt, a 5-minute turn deadline, and text-mode tool parses capped at 8/turn.
2. **Context window bloat** — r/LocalLLaMA ("context bloat is what made me go
   this direction"; "why AI coding agents waste half their context window"),
   r/AI_Agents (bloat in continuous loops). → Ket: history already capped at 30
   messages, file mentions truncated, tool results truncated — NEW: a 100,000
   character budget on the conversation (newest messages kept, oldest dropped,
   with an explicit trim note) so 30 long messages can no longer blow the window.
3. **State corruption / unreliable memory** — the OpenClaw post-mortem
   ("memory is unreliable and you don't know when it will break"), r/AI_Agents
   ("state-integrity problem"). → Ket: atomic writes everywhere
   (`writeJsonAtomic`), corrupt JSON quarantined as `.corrupt` with a fallback
   value, a schema-validated settings store (unknown keys dropped, wrong types
   coerced — garbage `null`s can no longer sneak into string lists), and now
   Phase 3's snapshots + one-click rollback.
4. **Silent failures** — r/AI_Agents ("self-monitoring cannot be your only
   liveness check… empty results for most of a day before anyone noticed").
   → Ket: the V5.14.2 no-silent-failures rule plus the new queue logging
   (`notify:error` → `ket-events.log`) and the quiet-retry escalation — a
   background failure always ends in either recovery or ONE visible, exact card.

Sources are in the References section at the bottom.

## Other fixes found while testing

- Settings `strArr` coercion now drops `null`/`undefined`/empty entries instead
  of stringifying them ("null" no longer appears in lists like blocklists).
- The study focus session auto-closes a previous one (only ever one active).
- The undo toast button can now carry a custom label ("Restart now" for rollback).
- The CAPTCHA wait budget is only added to a consult's hard deadline when the
  window is actually visible for you (invisible consults stay tightly bounded).

## Verification (all run on this machine, 3 consecutive times each)

```
node scripts/build-renderer.cjs           # OK
npx vitest run                            # 187 passed | 1 skipped ×3 runs (retest round)
npx electron . --selftest                 # SELFTEST OK ×3
npx electron . --smoke                    # SMOKE OK ×3 (now also asserts the
                                          #   study dashboard, the Board, and the
                                          #   Rollback button)
python3 scripts/capture-shots-v5143.py    # visual check of all new views
```

## Files changed in this pack

```
electron/notify.cjs        — NEW: the notification queue + withQuietRetry
electron/study.cjs         — NEW: the KeT Study store (sessions/materials/SRS/progress)
electron/pdftext.cjs       — NEW: dependency-free PDF text extraction
electron/safestate.cjs     — NEW: safe-state snapshots + one-click rollback + debug capture
src/study.jsx              — NEW: the study dashboard + the chalk Blackboard
test/phase1-5.test.mjs     — NEW: 25 regression tests for every phase
electron/main.cjs          — queue wiring, study/safestate IPC, quiet-retry timers,
                             boot + pre-apply snapshots, agentContext
electron/preload.cjs       — study.* + safestate.* bridges
electron/settings.cjs      — notifications/study/safestate schema + strArr null fix
electron/agent.cjs         — Jarvis persona, context budget guard, onUserNotify
electron/webpool.cjs       — onUserNotify passthrough
electron/tools.cjs         — study_snapshot/study_add_material/study_add_cards
                             + web_consult user notify
electron/webconsult.cjs    — humanInsert, patient captcha wait, onUserNotify,
                             popAndWait resume fix + RETEST-ROUND fixes: destroyed-window
                             re-creation, honest both-walls deadline (consultDeadline),
                             zombie stale-checks before Enter, svc scoped for the catch
src/app.jsx                — Study view + Board view + seg + rollback button +
                             new smoke assertions
src/settings.jsx           — notification queue rows + Safe version card
src/app.css                — board + dashboard styles
scripts/capture-shots-v5143.py — NEW: visual check capture script
test/web-ai-retest.test.mjs — NEW: the 15-test adversarial web-AI retest round
package.json               — 5.14.3
README.md / DEBUG-INFO.md / FIX-NOTES.txt / MANIFEST.txt — updated
```

## References (Phase 5 research)

- AutoGPT issue #1994 — agent gets stuck in a loop: https://github.com/Significant-Gravitas/AutoGPT/issues/1994
- Claude Code issue #59318 — repeated same-tool infinite loops: https://github.com/anthropics/claude-code/issues/59318
- r/LangChain — "our agent kept calling the same tool forever": https://www.reddit.com/r/LangChain/comments/1p7crcy/
- r/LocalLLaMA — context bloat in coding agents: https://www.reddit.com/r/LocalLLaMA/comments/1rr5fo5/
- r/AI_Agents — stopping context bloat in continuous loops: https://www.reddit.com/r/AI_Agents/comments/1u11qkx/
- r/LocalLLaMA — OpenClaw post-mortem (unreliable memory, silent breakage): https://www.reddit.com/r/LocalLLaMA/comments/1skce14/
- r/AI_Agents — "state-integrity problem" in long-running agents: https://www.reddit.com/r/AI_Agents/comments/1whlop5/
- r/AI_Agents — "self-monitoring cannot be your only liveness check": https://www.reddit.com/r/AI_Agents/comments/1wpm4hn/
