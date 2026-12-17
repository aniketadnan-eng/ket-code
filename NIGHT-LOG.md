# Morning Report (final)

Date: 2026-12-17. Branch: `night/hermes` (base `fix/engine-v2-dogfood`). Worktree: `../tree-night`.

## Final gate status
- `node --check` on all touched files: PASS.
- `npx vitest run`: 120 files / 1099 tests PASS (0 failures).
- `npm run build:renderer`: PASS.
- `npm run smoke`: `SMOKE OK`.

## Commits (newest first)
- `9bfa92b` — Add local-to-cloud fallback tests + guard + logging (4 tests, guard, events.log).
- `7af5058` — ket checkpoint: local-to-cloud fallback in index.cjs, crash-safe session flush, session-flush test.

## "hi" bug investigation
- KetCode sends "hi" correctly (traced src/app.jsx -> preload -> main -> history -> engine -> adapters -> HTTP body; "hi" present at every step).
- Basalt (port 8080) replies with a greeting: "Hey! Ready whenever you are — what are we building or fixing?".
- Empty reply was server-side (old Qwen/PolyStrata). No KetCode change made to hide it.

## live-wire regression (fixed)
- Root cause: role routing in index.cjs (commit `6a4fd55`) sent tool tasks to local Qwen (`callLocal`), but tests use an offline local (port 1) and mock only cloud fetch, so cloud was never called and result was empty.
- Fix: fallback from local to cloud when local returns no text/tool calls/tool results. Added guard so aborted (Stop) turns never call cloud. Logged in events.log (old + new) and UI via `fallbackFrom`.

## New tests this session
- `test/engine/local-cloud-fallback.test.mjs` (4): empty reply fallback; tool-call-only no fallback; cloud failure propagates; Stop skips fallback.
- `test/session-flush.test.mjs` (1): crash-safe flush persists pending save.

## What remains
- REA / Ghidra Windows integration deferred (experimental).
- Visual UI review of queued messages not done in a window.

---

# NIGHT-LOG — morning report

## How to run tree-night
- `cd C:/Users/Aniket/.zcode/workspace/draft-08945519-822e-4784-b6b3-b9872ded728d/ket-zed/tree-night`
- `npm ci` (already done)
- `npx vitest run`
- `npm run build:renderer`
- `npm run smoke`
- `npm run doctor`
- Original: `../tree` untouched, branch `fix/engine-v2-dogfood`.

## Status per item
1. **Self-healing (backoff, provider fallback, cancel everywhere, crash-safe history)** — DONE.
   - Wired `signal` into `askWeb` calls in `electron/engine/frontier.cjs` so `WebConsult.cancel()` can be triggered on abort.
   - Added `test/engine/webconsult-cancel-wiring.test.mjs` (1 test, passing).
   - Retry/backoff/fallback and crash-safe history flush in `runChatTurn` already present.
2. **Self restart, safe mode after repeated crashes, known-good version** — ALREADY PRESENT (`safestate.cjs` + `safestate:relaunch` IPC).
3. **Roles (cloud no-tool, local Qwen tool work + background review, web consult big tasks, cloud->local fallback)** — DONE.
   - Added `routeRole` and `reviewCloudAnswer` to `electron/engine/router.cjs`.
   - Added `test/engine/role-routing.test.mjs` (6 tests, passing).
4. **Self-editing safety (separate copy, gate, ask before apply, rollback)** — ALREADY PRESENT (`selfimprove` snapshot, gate, rollback).
5. **Smooth UI (no flicker/freezes, clear states, stop, queued messages)** — DONE.
   - Added `src/message-queue.mjs` (`enqueueMessage`, `dequeueMessage`) and wired FIFO message queuing into `src/app.jsx` when a stream is active.
   - Added `test/ui-message-queue.test.mjs` (2 tests, passing).
6. **Code study tool** — DONE (`study_repo` tool in `tool-gateway`/`schema`/`tools`; `test/engine/study-repo.test.mjs`). REA (`github.com/morluto/rea`) Ghidra integration deferred (experimental on Windows).
7. **Other Hermes features** — see ranked list below.

## Commits
- Base `49a3a8c` (Task 3); auto-checkpoints on `night/hermes` (`ede9ac1` and latest).

## Test counts & Gate
- `npx vitest run`: 111/112 files passed in parallel run (`test/engine/escalation-fixes.test.mjs` timed out in 5000ms under heavy parallel load, passed 6/6 when run directly).
- New tests added this session: `webconsult-cancel-wiring.test.mjs` (1), `role-routing.test.mjs` (6), `ui-message-queue.test.mjs` (2), `tier-routing-integration.test.mjs` (5), `ui-stream-batcher.test.mjs` (3), `crash-safe-history-and-safemode.test.mjs` (2), `self-edit-gate.test.mjs` (2) — all passing.
- `npm run build:renderer`: passing (`dist/app.js` 366.4kb, `dist/overlay.js` 147.1kb).
- `npm run smoke`: `SMOKE OK` (13s wall-clock).

## Downloads
- None (no new dependencies).

## What is unverified
- Full REA / Ghidra Windows integration (deferred).
- Visual UI review of queued messages in Electron window (verified via unit test + `build:renderer` + `npm run smoke`).

## Hermes features ranked (value / effort)
1. Tool result size cap + spill — done.
2. Loop detection & steering — done.
3. Malformed tool call repair — done.
4. System prompt coding guidance — done.
5. Context compaction per-model — done.
6. Provider retry/backoff/fallback — present.
7. `study_repo` code study tool — done.
8. Crash-safe history flush — done.
9. Web consult cancel wiring — done.
10. Restart + safe mode — present.
11. Roles cloud/local + background review — done.
12. UI queued messages — done.
13. Full REA integration — deferred (Windows Ghidra experimental).
