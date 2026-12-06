# KetCode Debug Information

## Project Overview

**What this is:**
KetCode is a multi-mode Windows desktop application built with Electron + React. It provides four modes:
- **Ket Code** — An agent that builds things and acts on your PC (file operations, commands, web fetch, open apps)
- **Ket Study** — Study command centre: focus sessions (Pomodoro + distraction blocker), a knowledge hub (notes/PDFs/pictures/flashcards), progress analytics, and the chalk **Blackboard** (drop a PDF or picture, paste, ask)
- **Ket Talk** — Journal and support
- **Ket Routine** — Timetable, XP tracking, quests with alerts

**Technical Stack:**
- Electron 33.3.1 for desktop app
- React 18.3.1 for UI
- esbuild for bundling
- Vitest for unit tests

**Storage:**
All local data in `%LOCALAPPDATA%\KetCode\` — JSON files for sessions, routine, alerts, memory, settings, the encrypted keys dir, `ket-events.log` (the Ket event log), and `models\` (the offline voice model after its one-time download).

**Build/Run:**

```bash
npm install                    # Install dependencies
node scripts/build-renderer.cjs  # Bundle renderer
npx electron . --selftest      # Run gate: prints SELFTEST OK
npx electron . --smoke         # Run gate: element assertions, SMOKE OK
npx vitest run                 # Run unit tests
./build_exe.ps1                # Full build + gates
```

## Error Context (What's Broken)

**Status: FIXED in 5.14.2 + 5.14.3 — see CHANGES-V5.14.3.md.** 5.14.2 fixed the silent-stop,
voice input, route buttons, crafted prompts and open_app. 5.14.3 applies the rest of the
master directive: the notification queue (no spam), the KeT Study dashboard with the
Blackboard, one-click safe-state rollback, the Jarvis persona + human-paced typing + the
CAPTCHA human-in-the-loop protocol, and community-researched guardrails — all verified 3x.
A final adversarial RETEST ROUND of the web AI found and fixed 4 more real bugs (a closed
window bricked later consults; a both-walls consult was cut off mid-solve; a zombie could
press Enter into a newer turn; "svc is not defined" masked real load errors) — covered by
`test/web-ai-retest.test.mjs`.

**V5.14.4 — SELF REVIEW:** Ket can send ITSELF to a free web AI for a review + small
tweaks and apply them on itself. Package (a real zip + the sources inline, secrets
scrubbed) → send → WAIT PATIENTLY (a 10-minute answer poll — the slow z.ai reply is
never an error) → parse the tweaks (fenced blocks, path comments) → guard (only pasted
files, small tweaks only — a rewrite is refused) → real gates (node --check + Ket's
own 210-test suite inside a fresh working copy + the renderer build) → the inbound
zip → apply on itself with a rollback zip written first. Tools: `self_review`,
`self_review_apply`; also Settings → Data → Self review. Details:
CHANGES-V5.14.4.md.

**V5.14.5 — REAL WEB UPLOADS + THE AHA TUTOR:** (1) Files go into the web chats as
REAL uploads: three routes (the composer's own `<input type=file>` through a
DataTransfer → a synthetic drag-and-drop → a paste event for images), each VERIFIED
by the attachment chip/preview before the next is tried; an "uploading…" state
extends the wait patiently; a refused file is never an error (attachFailed + the
PDF text extracted locally as the fallback). Images/files the web AI sends BACK
are captured from the answer (canvas→base64 for images, fetch→base64 for links) and
shown in the chat (wantMedia). A message with files routes a web consult FIRST
(unless Self). (2) Self review: z.ai → ChatGPT → Gemini in order, the actual ZIP
uploaded as a file on every attempt (honest zipUploaded). (3) Ket Study's Aha
tutor (electron/ahaboard.cjs + the AhaBoard in study.jsx): Topic / Exam prep /
Homework with ONE hint at a time and a homework-only reveal guard. Storage:
data/webdrop/ (outgoing copies) + data/webmedia/ (returned media, containment-
checked before open). Covered by test/v5-14-5.test.mjs (26 tests). Bugs fixed
while testing: a const chip-wait deadline crashed every slow upload
("Assignment to constant variable"); "PART 3/7" headers were never parsed; a
no-changes review lost its zipUploaded flag. Details: CHANGES-V5.14.5.md.

Reported problems and their V5.14.2 root causes:
1. "I push it to use AI and it just suddenly stops, no reply" — three stacked bugs:
   the stall watchdog's abort never reached the fetch (wrong signal passed), a stall
   surfaced as `.aborted` (looked like the user pressed Stop → empty, invisible reply),
   and the stall-retry flag could loop one model forever. Plus a hung web consult
   (no `loadURL` timeout) froze `busy` forever — every later consult returned
   "A consult is already running" until restart.
2. Voice input did nothing — the offline whisper model is never bundled in source
   zips, and it was only ever looked up in bundled locations. First mic use now offers
   a one-time ~40 MB download (huggingface.co) into `%LOCALAPPDATA%\KetCode\models`;
   after that STT is fully offline. (`voice.modelConsented` was also missing from the
   settings schema, so consent could never be stored — fixed.)
3. New in 5.14.2: Auto/Web/Self route buttons in the composer (Web = crafted, polite
   consult to a free web AI first; Self = your models only, never web AI), crafted
   human prompts for every web-AI send (webprompt.cjs), the `open_app` tool, the
   Ket event log, web consults on exact errors when actions fail, and a
   "new message aborts a stuck previous turn" rule.
4. New in 5.14.3 (the master directive pack): ONE notification queue with rate
   limiting / dedupe / priority tiers / burst collapse (no more alert spam), the
   KeT Study dashboard (Pomodoro + distraction blocker, knowledge hub, flashcards
   with spaced repetition, streaks / weak areas / review schedule) and the chalk
   Blackboard (drop a PDF or picture, paste, ask — the answer gets written in
   chalk), dependency-free PDF text extraction, safe-state snapshots + the
   one-click "Rollback to Safe Version" shield button, the Jarvis persona,
   human-paced typing, the exact "CAPTCHA detected — please solve to continue"
   protocol with patient waits and instant resume after solving, and guardrails
   for the four community failure modes (tool loops, context bloat, state
   corruption, silent failures). Details + sources: CHANGES-V5.14.3.md.

**How to verify:**
```bash
npx vitest run                 # 236 passed | 1 skipped (skipped = Z Code CLI absent; it runs+passes where ZCode is installed)
npx electron . --selftest      # SELFTEST OK
npx electron . --smoke         # SMOKE OK
```

## Environment Variables

Required (names only):
- OPENAI_API_KEY
- ANTHROPIC_API_KEY
- GEMINI_API_KEY (optional)
- HUGGINGFACE_API_TOKEN (only if using HF provider override)

## Notes

- The offline Whisper model (whisper-tiny.en q8) is NOT bundled in source zips by
  design — it is downloaded once with consent on first mic use (voicemodel.cjs).
- The Z Code CLI unit test is environment-aware: runs where ZCode is installed
  (Aniket's PC), skips elsewhere.
