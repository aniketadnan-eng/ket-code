# Ket Code V5

One Windows app, four modes: **Ket Code** (agent that builds things and acts on your PC),
**Ket Study** (study command centre + the chalk Blackboard), **Ket Talk** (journal and
support), **Ket Routine** (timetable, XP, quests, alerts, guardian).

Clean-room product: no code, branding, or network services from any other product.
Electron + React. Local data only, no telemetry, no auto-update. The network guard refuses
and counts every non-loopback request at boot; your model URLs are the only traffic, and
the offline voice model ships inside the app (no download, no accounts).

## What V5 does (the short version)
- **Real actions, never claimed**: the model gets real tools — `create_event_alert`,
  `set_reminder`, `routine_add_task`, `power_schedule` (sleep/shutdown with a countdown +
  Cancel), `clean_laptop` (dry-run scan first, then clean), `run_command`, file tools,
  `web_fetch`, `memory_write`. A reply may only claim an action if a tool result exists;
  the UI renders the confirmation card from the *tool result*.
- **Permission modes like Z/Claude Code**: Plan (read-only, ends with a proposal) / Ask
  (approve each mutation via an inline card) / Auto (mutates; dangerous tools still ask).
  Esc stops a running turn; errors show the provider's real text with a Retry button.
- **Alerts that survive restarts**: on-screen overlay top-center with an animated countdown
  ring + progress bar, Snooze 5 min / Dismiss, Windows toast, lead times 30/10/5/0 (editable),
  missed-while-away summary on return, overdue nags (rate-limited). Strict cards wait for an
  answer; no yes/no dialogs anywhere — instant action + Undo toast (6 s) instead.
- **The Guardian**: "away 30 min + my routine shows class/tasks" → sleep with a countdown
  card you can cancel. Rule is configurable in Settings → Routine.
- **Laptop cleaner**: conservative categories (temp, Windows temp, crash dumps, recycle bin,
  browser caches, thumbnails, npm/pip/uv caches). Junctions are never followed, locked files
  are counted, nothing outside the category roots is touched, dry-run by default.
- **Voice chat**: push-to-talk mic button, offline speech-to-text (whisper-tiny.en q8,
  bundled, ~0.3 s per command on a modern CPU), spoken replies via Windows voices,
  optional hands-free mode. Provider-based STT also supported.
- **Plugins**: Claude Code plugin format (`plugin.json` + skills/, commands/, agents/,
  hooks/, .mcp.json) under `%LOCALAPPDATA%\KetCode\plugins`. Slash commands with
  $ARGUMENTS, skills, MCP servers (stdio, JSON-RPC).
- **Self-improvement (locked by default)**: Ket edits a *working copy* of its own UI, builds
  it with the bundled esbuild, and shows a diff + Apply/Discard card. Apply swaps the
  renderer and keeps last-good; two failed boots auto-rollback. Main-process changes are
  shown as diffs but need a rebuild — never hot-applied. Revert lives in Settings → About.
- **Ket Routine**: weekly template materialises your tasks each day, XP ledger with partial
  credit and undo, ranks E→S, streak with at-risk warning, "most important now" highlight,
  AI proposals that are validated and only applied on click.
- **KeT Study dashboard (V5.14.3)**: Pomodoro focus sessions with a distraction blocker,
  a knowledge hub (notes, PDFs with offline text extraction, pictures, pastes),
  flashcards with spaced repetition, and progress analytics (streaks, weak areas,
  14-day chart, 7-day review schedule).
- **The Blackboard (V5.14.3)**: a chalk-on-blackboard way to ask — drop a PDF or a
  picture on the board, paste text, or just ask; the answer gets written in chalk.
  One button toggles Board <-> Chat. Board turns are saved as normal study sessions.
- **No notification spam (V5.14.3)**: every card flows through ONE queue —
  rate-limited, deduplicated, priority-tiered (strict "now" cards are never delayed);
  background errors retry quietly with backoff and surface at most one card.
- **Rollback to Safe Version (V5.14.3)**: the sidebar shield button restores the
  last verified snapshot in one click (broken state + logs captured to debug/ first).
  Snapshots: daily at boot, before every risky apply, and on demand.
- **Self review (V5.14.4)**: Ket sends ITSELF to a free web AI for a careful review
  + small tweaks — packages its own source (a real zip + the sources inline, secrets
  scrubbed), waits PATIENTLY for the slow reply (a 10-minute answer poll — a slow
  reply is never an error), gates the tweaks (node --check + Ket's own test suite
  inside a fresh working copy + the renderer build), and applies them on itself
  with a rollback zip written first. Ask "review yourself with the web AI" or use
  Settings → Data → Self review.
- **Real web uploads (V5.14.5)**: paste a screenshot, drop a PDF, or hit the **+**
  button — the file is uploaded into the web AI chat (ChatGPT / Gemini / z.ai) as a
  REAL file, verified by the attachment chip before the question is typed; an
  uploading state is waited out patiently, and a chat that refuses a file is never
  an error (a PDF's text is also extracted locally). Images and files the web AI
  sends BACK appear right in the chat. A message with files routes to a web AI
  first — they are the only ones that can truly read a file — unless the turn is
  explicitly Self-only.
- **Self review order + the real zip (V5.14.5)**: without a named service the
  review goes z.ai → ChatGPT → Gemini, uploading the actual source ZIP as a real
  file on every attempt; the result says honestly whether the upload was confirmed.
- **The Aha tutor (V5.14.5)**: Ket Study → "Aha tutor" — ahaboard.ai-style intuitive
  teaching. Topic (a lesson in parts, "PART 3 of 6", explain-differently any time),
  Exam prep (your notes as a PDF/picture: every key point + the classic trap, then
  a one-question-at-a-time quiz on the shaky bits), Homework (ONE hint at a time —
  the full solution only on an explicit give-up). Drop or pin a picture/PDF on it.

## Layout
- `electron/` — main process: stores (`settings`, `keystore`, `sessions`, `routine`, `alerts`,
  `memory`, `study`), providers (OpenAI/Anthropic/Gemini, native tool calling), the agent loop
  (`agent.cjs`) and built-in tools (`tools.cjs`), `guardian.cjs`, `power.cjs`, `cleaner.cjs`,
  `mcp.cjs`, `plugins.cjs`, `selfimprove.cjs`, `voice.cjs` + `stt-worker.mjs`,
  `notify.cjs` (the notification queue), `safestate.cjs` (snapshots + rollback),
  `pdftext.cjs` (offline PDF text), the web-AI drivers (`webconsult`/`webpool`/`webgen`/
  `webprompt`), `selfreview.cjs` (the self-review round trip),
  `windows.cjs` (windows/tray/overlay), and `main.cjs` wiring.
- `src/` — renderer: `app.jsx` shell/chat, `routine.jsx` dashboard, `study.jsx` (the KeT Study
  dashboard + the Blackboard), `models.jsx`, `settings.jsx`, `voice.js`, `overlay.jsx`
  (the alert/countdown window), markdown.
- `models/` — the bundled offline whisper model (ships via extraResources).
- `test/` — vitest unit tests (temp dirs only) + the renderer check bridge.
- `scripts/build-renderer.cjs` — esbuild bundles app + overlay + check page.
- `build_exe.ps1` — full build: bundle → unit tests → exe → **launch the built exe with
  --selftest and --smoke**.

## Commands
```
npm install                    # first run
node scripts/build-renderer.cjs
npx electron . --selftest      # gate: prints SELFTEST OK
npx electron . --smoke         # gate: element assertions, prints SMOKE OK
npx vitest run                 # unit tests
./build_exe.ps1                # full build + gates on the built exe
```

## Data (all local, %LOCALAPPDATA%\KetCode)
sessions.json, routine.json + routine-config.json, alerts.json, study.json, models.json
(keys encrypted via OS credential store), memory.json, settings.json, plugins/,
safe-states/ + debug/ (rollback snapshots + captured diagnostics), renderer-current/ +
renderer-last-good/ (self-improvement). Open it from Settings → Data.
