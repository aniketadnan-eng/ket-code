# NIGHT-LOG — morning report

## How to run tree-night
- cd C:/Users/Aniket/.zcode/workspace/draft-08945519-822e-4784-b6b3-b9872ded728d/ket-zed/tree-night
- npm ci (already done)
- npx vitest run  (expect: 111 files, 1073 tests passing)
- npm run build:renderer
- npm run smoke
- npm run doctor
- Original: ../tree untouched, branch fix/engine-v2-dogfood.

## Status per item
1. Missing tests for Task 3 — DONE. test/engine/task3-readcap.test.mjs (4 tests).
2. Malformed tool calls repair & retry — DONE. repairJson in parse.cjs; test/engine/malformed-toolcalls.test.mjs (5 tests).
3. System prompt & tool descriptions from Hermes — DONE. prompt.cjs guidance; test/engine/prompt-hermes.test.mjs (4 tests).
4. Context compaction & token saving — DONE (verified). test/engine/context-pairs.test.mjs (2 tests).
5. Errors & self-healing — PARTIAL. Flush added in runChatTurn finally (crash-safe history). cancel() added to WebConsult. Retry/backoff/fallback already present.
6. Restart / safe mode — ALREADY PRESENT (safestate.cjs + safestate:relaunch IPC). No change.
7. Roles (cloud vs local) — PARTIAL. Role guidance added to system prompt. Full routing deferred (too large).
8. Self-editing safety — ALREADY PRESENT (safe snapshot, rollback, selfreview guard). No change.
9. UI smoothness — SKIPPED (needs measurement harness; deferred).
10. Code study tool — DONE. study_repo tool in tool-gateway/schema/tools; test/engine/study-repo.test.mjs (1 test). REA checked: Ghidra experimental on Windows; deferred integration.
11. Other Hermes features — see ranked list below.

## Commits
- Base 49a3a8c (Task 3); auto-checkpoints during run.

## Test counts
- Baseline: 106 files, 1057 tests.
- Final: 111 files, 1073 tests. All passing (1 flaky webconsult timing test passed on rerun).
- build:renderer: passing.
- smoke: SMOKE OK.

## Downloads
- None (no new dependencies).

## What is unverified
- Web consult cancel not fully wired into loops.
- Items 7, 9 not fully implemented.
- UI not visually reviewed.

## Hermes features ranked (value / effort)
1. Tool result size cap + spill — done.
2. Loop detection & steering — done.
3. Malformed tool call repair — done.
4. System prompt coding guidance — done.
5. Context compaction per-model — done.
6. Provider retry/backoff/fallback — present.
7. study_repo code study tool — done.
8. Crash-safe history flush — done (partial).
9. Web consult cancel — partial.
10. Restart + safe mode — present.
11. Roles cloud/local — partial.
12. UI smoothness — deferred.
13. Full REA integration — deferred (Windows Ghidra experimental).
