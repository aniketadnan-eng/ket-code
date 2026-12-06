# KetCode V5.14.5 — What Was Fixed and Added

**The headline: Ket can now truly and fully use the web AIs — your FILES go in as
real uploads, and their files come back into the chat. Plus Ket Study gets the
Aha tutor (ahaboard.ai-style intuitive teaching), and self review now sends the
actual ZIP into z.ai first, then ChatGPT, then Gemini.**

## 1. Real file uploads into the web chats (Ket Code + Ket Study)

Paste a screenshot, drop a PDF, or hit the **+** button next to the box — the
file is uploaded into the web AI chat as a REAL file, exactly like a person
does it:

1. **Three routes, in order, each VERIFIED before the next is tried:**
   the composer's own `<input type=file>` (files set through a DataTransfer,
   like a real click) → a synthetic drag-and-drop on the composer → a paste
   event (screenshots).
2. **Verification:** the attachment chip/preview must actually show up (the
   chip, the file name in the page, or a fresh preview image by the composer).
   An "uploading…" state extends the wait patiently — big files are normal.
3. **A refused file is NEVER an error.** The ask continues as text and the
   result says honestly what did not attach. A PDF also gets its text
   extracted locally, so even a text-only path works.
4. **The files come BACK.** When the web AI returns an image (an edited
   picture, a diagram) or a downloadable file, it is captured from the answer
   and shown right in the Ket chat — images inline, files as openable cards.
5. **A message with files routes to a web AI FIRST** (ChatGPT / Gemini /
   ChatGPT/GLM) — because only they can truly read a file — unless the turn is
   explicitly Self-only. Local models still get images natively + the
   extracted PDF text.
6. Composer: up to 4 files, 8 MB each; drag-drop anywhere on the composer;
   Ctrl+V pastes a screenshot straight into the chips.

## 2. Self review: the ZIP goes in for real — z.ai first, then ChatGPT, then Gemini

"Review yourself with the web AI" still packages the source zip, but now it
UPLOADS that zip as a real attached file on every attempt, and without an
explicit service it follows the order you asked for: **z.ai → ChatGPT →
Gemini** — a failure moves to the next one with an honest note (and a
login/CAPTCHA wall is not retried blindly). The inlined sources stay the
reliable path, so a chat that won't take files still reviews fine; the result
says whether the zip upload was confirmed (`zipUploaded`).

## 3. The Aha tutor (Ket Study → "Aha tutor"), in the spirit of ahaboard.ai

The intuitive way to learn — one small part at a time, and the student does
the work:

- **Topic** — "teach me X": a lesson in short parts ("PART 3 of 6" tracked
  automatically), intuition before jargon, one tiny example + one check
  question per part, and **Explain differently** whenever a part doesn't
  click.
- **Exam prep** — drop/pin your notes (PDF or picture rides into the web AI as
  a real file): every key point one at a time, each with the classic trap
  flagged, then a **quiz on the shaky bits** — one question at a time, misses
  explained.
- **Homework** — drop a picture of the problem or type it: **ONE hint at a
  time**. The tutor never just gives the answer; it checks your attempt step
  by step and nudges. The full solution only ever appears on an explicit "I
  give up" (with a confirm).
- Attach a picture/PDF anywhere on the tutor; the same "PART x of y" /
  "HINT n" contracts the tests check.

## Also in this pack

- The web pool passes `attachments` + `wantMedia` through to the driver and
  logs the file names in the send log.
- `web_consult` (the model tool) carries your attached files too.
- webdrop: uploads are recorded in `data/webdrop/`, returned media lands in
  `data/webmedia/` — every opened path is containment-checked.

## Bugs found while testing this feature (fixed)

- **A `const` deadline killed every slow upload**: the chip-wait deadline was
  declared `const` and reassigned on "uploading…" — one slow upload crashed
  the whole consult with "Assignment to constant variable". Now `let`.
- **"PART 3/7" was never parsed** (only "PART 3 of 7"): the part-header regex
  required spaces around the slash — the tutor lost progress tracking on
  slash-style headers. Both copies fixed (engine + renderer).
- **A no-changes review reply lost `zipUploaded`**: the honest zip-upload
  flag was written into the job file but not returned to the caller — the
  Settings card and tool result never saw it.

## Verification (all run on this machine, 3 consecutive times each)

```
node scripts/build-renderer.cjs           # OK
npx vitest run                            # 236 passed | 1 skipped ×3 runs
npx electron . --selftest                 # SELFTEST OK ×3 (new: web uploads +
                                          #   aha tutor + webdrop contracts)
npx electron . --smoke                    # SMOKE OK ×3 (new: asserts the Aha
                                          #   tutor board + the attach button)
```

## Files changed in this pack

```
electron/webconsult.cjs    — REAL file uploads (3 routes, chip verification,
                              patient uploading states) + media extraction
                              (images/files from the answer) + attachMs budget
electron/webprompt.cjs     — craftAttachmentPrompt (polite, names the files,
                              embeds the extracted PDF text, scrubbed)
electron/webpool.cjs       — attachments + wantMedia passthrough + send log
electron/webdrop.cjs       — NEW: upload/media storage (sanitize, save,
                              containment guards)
electron/selfreview.cjs    — the zai → chatgpt → gemini order, the real zip
                              upload on every attempt, honest zipUploaded
electron/ahaboard.cjs      — NEW: the tutor engine (prompts, PART/HINT
                              contracts, the state machine with the
                              homework-only reveal guard)
electron/agent.cjs         — files force the web route (unless Self), the
                              attachment prompt, media events + result, PDF
                              text into the local models' context
electron/tools.cjs         — web_consult carries the chat's attachments
electron/main.cjs          — chat files intake (cap/validate/PDF text/record),
                              webdrop:save/open IPC (containment-checked),
                              selftest contracts
electron/preload.cjs       — the webdrop bridge
src/app.jsx                — the attach button/chips/drop/paste, media
                              display, the Aha tutor mount + smoke assertions
src/study.jsx              — NEW: AhaBoard (topic/exam/homework) + the
                              Blackboard now sends real files too
src/app.css                — chips, media, and the Aha board styles
test/v5-14-5.test.mjs      — NEW: 26 tests (upload routes + verification +
                              patient uploading, refusals are never errors,
                              media back, pool passthrough, the self-review
                              order + zip, the agent's file-first routing +
                              SELF guard, the attachment prompt, webdrop,
                              every tutor contract)
package.json               — 5.14.5
README.md / DEBUG-INFO.md / FIX-NOTES.txt / MANIFEST.txt — updated
```
