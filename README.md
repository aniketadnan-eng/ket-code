# Ket Code V5

One Windows app, four modes: **Ket Code** (agent that builds things and acts on your PC),
**Ket Study** (study command centre + the chalk Blackboard), **Ket Talk** (journal and
support), **Ket Routine** (timetable, XP, quests, alerts, guardian).

The app source in `electron/` and `src/` is written for KetCode, with no branding or network
services from any other product. One part is ported from another project: the fuzzy
`old_string` matching in `electron/engine/edit-replacers.cjs` comes from OpenCode's edit tool
(MIT license). The bundled skills in `electron/bundled-skills/` also come from outside authors
(for example Hermes Agent / Nous Research, MIT license; see the `author` and `license` fields
in each `SKILL.md`). See `THIRD-PARTY-NOTICES.md` for the license texts. Third-party parts keep
their own licenses.
Electron + React. Local data only, no telemetry, no auto-update. The Electron browser network
guard blocks and counts non-loopback requests except the explicitly used web-consult browser.
Model API calls, `web_fetch`, and DuckDuckGo `web_search` are intentional network features.
Search queries are sent to DuckDuckGo, so keep them short and never include secrets or private
details. The offline voice model can be installed after explicit consent.

## What V5 does (the short version)
- **Real actions, never claimed**: the model gets real tools — `create_event_alert`,
  `set_reminder`, `routine_add_task`, `power_schedule` (sleep/shutdown with a countdown +
  Cancel), `clean_laptop` (dry-run scan first, then clean), `run_command`, `glob`, file tools,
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
- **Plugins**: Add a Claude Code-style plugin folder or a standalone Markdown skill from
  Settings → Plugins. Standalone skills are wrapped into Ket's `skills/<name>/SKILL.md`
  format. Plugins can be removed from the same screen; MCP servers start on demand. Review
  hook/MCP code before using it.
- **DuckDuckGo search**: `web_search` returns bounded titles, snippets and links for current
  public-web lookups. The Daily coach uses it for recent-news questions; search terms are sent
  to DuckDuckGo and should not contain secrets or private details.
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

## V5.16 — Ket Coach and Ket Chess (tabs inside Ket Study)
Two panes live in **Ket Study → Coach** and **Ket Study → Chess** (not new sidebar modes —
training belongs in one place). The design follows one rule: **JavaScript owns truth, the local
model is the writer, the cloud is the solver.**

- **`electron/chess.cjs`** — a dependency-free 0x88 move generator, proven by perft against the
  published reference counts (startpos, Kiwipete, positions 3–6 to depth 3–4 — exact). SAN, FEN,
  mate/stalemate/insufficient detection, a material+PST evaluator, a depth-limited search that
  prefers mate, an Elo→(depth, blunder-rate) profile for the opponent, and a **puzzle miner**
  that only emits puzzles it has *proved*: mate-in-1 by replay, mate-in-2 with a full defence
  tree (every legal reply still gets mated), material wins re-checked after the engine's answer.
  Nothing is hard-coded from a model's memory of a position.
- **`electron/coach.cjs`** — the learner model: MCQ validation (4 distinct options, one keyed
  answer, a real explanation, no "all of the above"), Wilson-lower-bound mastery per topic, an
  SM-2-style ladder `[1,2,4,7,14,30,60]` days (hinted solves advance one step, a miss collapses
  to hours), Elo for games (K 24, 18 in short games) and for puzzles (K 22, 14 hinted), and
  **personality traits inferred from behaviour** — answer time vs accuracy, guessing, verbal vs
  numeric, with the evidence count that produced each one, so you can see and delete what it
  thinks it knows. A missed chess pattern is written back as a *question* about that motif.
- **`electron/coach-director.cjs`** — the routing. The local model is handed the learner data
  block plus a script (`coach.scriptGet/Set`, editable in the UI) and must return one JSON
  object; the validator's complaints are fed straight back for a self-repair pass; if the model
  still fails, the built-in bank serves the session and says so. Items the writer flags
  (`needsCloud`) — or that the heuristic recognises as multi-step — go to the cloud coder to be
  solved independently. Agreement marks the item `verified: cloud`; **disagreement retires the
  item** rather than serving a coin-flip answer key. A dead endpoint degrades to the template
  bank instead of throwing.

Measured on the target box (swift-qwen4 on an RTX 5060: 186.9 tok/s structured JSON, 4,013 tok/s
prefill, 66.8 tok/s conversation) is what put the boundaries there: local tokens buy question
*specs* and grading, never arithmetic, legality or prose; the ~4k tok/s prefill is why the whole
learner block rides along on every call. `UI: src/coach.jsx` (MCQ cards, keys 1–4, why-panel
after commit, mastery/traits/script panels) and `src/chess.jsx` (chess.com-style board: click or
drag, legal-move dots, eval bar, move list, capture trays, puzzle proof tree, resign/undo).

## Layout
- `electron/` — main process: stores (`settings`, `keystore`, `sessions`, `routine`, `alerts`,
  `memory`, `study`, `coach` + `coach-director` + `chess`), providers (OpenAI/Anthropic/Gemini, native tool calling), the agent loop
  (`agent.cjs`) and built-in tools (`tools.cjs`), `guardian.cjs`, `power.cjs`, `cleaner.cjs`,
  `mcp.cjs`, `plugins.cjs`, `selfimprove.cjs`, `voice.cjs` + `stt-worker.mjs`,
  `notify.cjs` (the notification queue), `safestate.cjs` (snapshots + rollback),
  `pdftext.cjs` (offline PDF text), the web-AI drivers (`webconsult`/`webpool`/`webgen`/
  `webprompt`), `selfreview.cjs` (the self-review round trip),
  `windows.cjs` (windows/tray/overlay), and `main.cjs` wiring.
- `src/` — renderer: `app.jsx` shell/chat, `routine.jsx` dashboard, `study.jsx` (the KeT Study
  dashboard + the Blackboard), `coach.jsx` (the MCQ trainer), `chess.jsx` (the board),
  `models.jsx`, `settings.jsx`, `voice.js`, `overlay.jsx` (the alert/countdown window), markdown.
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
npm run preview                # the whole UI in a browser, no Electron (see below)
npm run preview:check          # 54 headless assertions against that preview
./build_exe.ps1                # full build + gates on the built exe
```

### Previewing the UI without Electron
`npm run preview` (→ `scripts/ui-preview.cjs`) builds `dist/`, then serves the real renderer
with the real stores and the real Engine v2, so you can click the actual app on
`http://localhost:4173`. `electron/preload.cjs` is parsed for its `ipcRenderer.invoke` /
`ipcRenderer.on` surface and mirrored by a same-origin bridge (`scripts/preview-bridge.js`:
`POST /__api` + `EventSource` on `/__sse`), and two throwaway OpenAI-compatible servers answer
on `127.0.0.1:8080` (local engine) and `127.0.0.1:20128` (localhost proxy) so the local/cloud
classifier has all three endpoint shapes to work with.

Everything is in temp dirs unless you pass `--data`/`--project`/`--keep`. Try
`list what files are in the folder` (local tier), then `use coder, list what files are in the
folder` — the harness override must keep the local engine completely idle. In **Ket Study** the
seeded session `Coach and Chess: start here` explains the two tabs; coach turns appear in
`/harness.json` under their own turn label, so you can see which endpoint answered each call.
`npm run preview`
also prints `/harness.json`: per turn, which endpoint answered, the tools it ran and the
llama.cpp-only sampling keys that were sent (they must never reach the proxy entry).
`npm run preview:check` asserts the same thing headlessly in jsdom
(`npm i --no-save jsdom` first; jsdom is not an app dependency).

## Data (all local, %LOCALAPPDATA%\KetCode)
sessions.json, routine.json + routine-config.json, alerts.json, study.json, models.json
(keys encrypted via OS credential store), memory.json, settings.json, plugins/,
safe-states/ + debug/ (rollback snapshots + captured diagnostics), renderer-current/ +
renderer-last-good/ (self-improvement). Open it from Settings → Data.
