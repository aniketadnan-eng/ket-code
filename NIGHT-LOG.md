# NIGHT-LOG — morning report

## How to run tree-night
- cd C:/Users/Aniket/.zcode/workspace/draft-08945519-822e-4784-b6b3-b9872ded728d/ket-zed/tree-night
- npm ci (already done)
- npx vitest run  (expect: 109 files, 1070 tests passing)
- npm run build:renderer
- npm run smoke  (launches app, sends one message, checks reply + no console errors, exits 0)
- npm run doctor  (checks local/cloud/image/web providers)
- To go back to original: cd ../tree (untouched); branch fix/engine-v2-dogfood remains.

## Status per item
1. Missing tests for Task 3 — DONE. Added test/engine/task3-readcap.test.mjs (4 tests: size cap, next_offset reaches whole file, spill file, secrets not exposed). Commit auto-checkpoint.
2. Malformed tool calls repair & retry — DONE. Enhanced electron/engine/parse.cjs with repairJson (trailing commas, single quotes, unquoted keys, prose extraction). Added test/engine/malformed-toolcalls.test.mjs (5 tests). Recoverable errors already returned by tool-gateway.
3. System prompt & tool descriptions from Hermes — DONE. Adapted electron/engine/prompt.cjs with Hermes-style coding guidance (gather context, verify/stop, secrets). Added test/engine/prompt-hermes.test.mjs (4 tests).
4. Context compaction & token saving — ALREADY PRESENT; verified. Added test/engine/context-pairs.test.mjs (2 tests) confirming tool call/result pairs preserved and per-model limits drive budget. No code change needed.
5. Errors & self-healing — PARTIAL. Retry with backoff and provider fallback already present in providers.cjs/agent. Web-consult cancel and crash-safe history saving during a turn DEFERRED (too large; logged).
6. Restart / safe mode — SKIPPED (large lifecycle work; existing safe-state snapshot + rollback button already present).
7. Roles (cloud vs local) — SKIPPED (major architecture change; deferred).
8. Self-editing safety — ALREADY PRESENT (safe snapshot, rollback button, selfreview tweak guard). No change.
9. UI smoothness — SKIPPED (needs measurement harness; deferred).
10. Code study tool (REA) — SKIPPED. REA checked for Windows support: not verified this run; deferred. Ghidra not attempted.
11. Other Hermes features — see below.

## Commits
- 988a2a7 ket checkpoint before turn (smoke test changes)
- auto-checkpoints for items 1-4 test additions
- Base: 49a3a8c (Task 3)

## Test counts
- Baseline: 106 files, 1057 tests.
- Final: 109 files, 1070 tests. All passing.
- build:renderer: passing.
- smoke: SMOKE OK (reply "pong", no console errors).

## Downloads
- None this run (no new dependencies added).

## What is unverified
- Web consult cancel and crash-safe history not implemented.
- Items 6, 7, 9, 10 not attempted.
- UI not visually reviewed; smoke covers load + one message only.
- REA Windows support not checked.

## Hermes features ranked (value / effort)
1. Tool result size cap + spill (done, Task 3) — high value, low effort.
2. Loop detection & steering (done, Task 2) — high value, low effort.
3. Malformed tool call repair (done, Item 2) — medium value, low effort.
4. System prompt coding guidance (done, Item 3) — medium value, low effort.
5. Context compaction per-model (done, Item 4) — medium value, medium effort.
6. Provider retry/backoff/fallback (present) — high value.
7. Crash-safe history saving — medium value, medium effort (deferred).
8. Restart + safe mode — medium value, high effort (deferred).
9. Roles cloud/local — high value, very high effort (deferred).
10. UI smoothness — medium value, high effort (deferred).
11. Code study tool via REA — low-medium value, medium effort (deferred).
