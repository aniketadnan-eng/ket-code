# Ket Code all-day log — 2026-12-21

Append-only. Times are UTC.

## 02:13 — Setup
- Repo: `C:/Users/Aniket/ketcode/ket-zed/tree`. Branch `allday-2026-12-21` from `main` (`3e49f8d`).
- Starting tree had the `ketgem` hybrid work staged but uncommitted. Committed it as the baseline commit (branch `baseline`). Baseline commit is now the reference for all comparisons.
- `docs/HANDOFF-PROMPT.md` is **not in this repo** (it exists only in the AI Studio handoff in `ketgem`). Read `docs/HYBRID.md`, `docs/ARCHITECTURE.md`, `docs/VERIFY-LIVE.md`, `eval/README.md` instead.
- Live endpoints reachable:
  - Local PolyStrata `http://127.0.0.1:8080/v1`, model `swift-qwen4-35b-a3b-gsq-rco-iq3_xxs`.
  - Cloud (OmniRoute) `http://127.0.0.1:20128/v1`, model `coder` (route `qwen/qwen3.8-27b`); chat completions work without a key, `/v1/models` requires one.
- Eval configs are kept in the system temp dir (`/tmp/ket-eval`), never in the repo, and never contain keys.

## 02:27 — Baseline recorded (commit 22197a2, branch baseline)
- `npx vitest run`: 158 test files, 1356 passed, 1 skipped, 0 failed.
- `MINIFY=0 node scripts/build-renderer.cjs`: ok.
- `node eval/run.mjs --mock`: 20/20 (avg steps 3.9, avg 0.1 s).
- Live eval run 1 (configs in temp dir, PolyStrata local + OmniRoute cloud):
  - local 19/20 (avg steps 4.8, avg 9.4 s). Failure: `15-readme-section` (`README.md missing "## Usage"`). Debug run shows the local model read README.md, ran list_dir, then asked a clarifying question instead of editing. Model behaviour, not a harness fault. Earlier run of the same task passed, so this is model nondeterminism.
  - cloud 20/20.
  - hybrid 20/20 (all tasks routed to the cloud worker because the router marks them as tasks/uncertain).
- Eval rows report `tokens=0` in all live modes: the adapters do not emit `usage` in the event shape the eval listens for. Logged as an open gap (BUG-004 candidate) for the scoreboard's token column.
- Scope note: this is a single agent session, not a literal 8–10 hour wall-clock run. I will work the queue in priority order, commit each verified change, and keep the log and scoreboard current.

## 02:30 — Cycle 1: critic/frontier git diff safety (BUG-001)
- Tried: reproduce noisy/failing `git diff` in a non-git temp folder via `critic.reviewEdits` and `frontier.readGitDiff`.
- Observed in Node 22: no visible noise because stderr was captured, but both files ran `git diff` through `execSync` with default stdio and silently swallowed errors. Hardened both to `execFileSync("git", ["diff","--no-color"], { stdio: ["ignore","pipe","ignore"] })`; exported `getGitDiff` / `readGitDiff` for tests.
- Test: `test/engine/critic-git.test.mjs` — non-git folder returns empty diff, subprocess prints no `usage: git` or `fatal: not a git repository`; a real temp git repo still returns the diff.
- Verify: focused 2/2; full suite 159 files / 1358 passed / 1 skipped; eval mock 20/20. Live local eval started (checkpoint below).
- Decision: keep (commit on this cycle).

## 02:39 — Cycle 1 live eval checkpoint
- Live local eval on commit `0fcb19f` (cycle 1): **20/20 passed** (task 15 passed this time; confirms the baseline 19/20 was model nondeterminism).

## 02:40 — Cycle 2: both workers down throws out of runTurn (BUG-006)
- Found with a routing probe: with both Cloud and Local entries configured, if the primary worker throws and its fallback also throws, `runTurn` rejected with the raw error in all three strategies.
  - `auto` and `cloud-first`: cloud branch fallback catch rethrew when primary `tier1` was empty.
  - `local-first`: the cloud fallback `runCoreLoop` had no try/catch at all.
- Fix (`electron/engine/index.cjs`): both fallback branches now keep partial `toolResults`/`toolHistory`, set `ok:false` and `error`, and let the engine's existing no-silence block produce the normal user-facing retry message. Abort still rethrows. Legacy non-tiered path is untouched (its existing test expects a throw).
- Test: `test/engine/routing-matrix.test.mjs` — 136 table rows: 3 strategies × 3 worker sets (both / cloud-only / local-only) × 3 intents (chat / task / vague) × 5 scenarios (cloud up / cloud down / cloud slow / local down / both down), plus a circuit-open test that checks the `"Cloud unavailable, using Local"` note and that Cloud is skipped.
- Verify: focused 136/136 + existing fallback/routing tests pass; full suite 160 files / 1494 passed / 1 skipped; eval mock 20/20.
- Decision: keep.

## 02:46 — Cycle 3: eval token accounting (BUG-004)
- Baseline live/mock eval rows all reported `tokens=0`; `eval/run.mjs` only counted usage from `onEvent` events, but the adapters return usage on the reply object and do not emit it as an event.
- Fix: wrap `callModel`/`makeCaller` (live) and the mock caller to add `usage.prompt_tokens` / `completion_tokens` (or `input_tokens` / `output_tokens`) from each reply. Removed the dead event-based counter.
- Test: new case in `test/engine/eval-harness.test.mjs` runs `--mock` and asserts every row has `tokens > 0`. Live check: single task `05-find-definition` reported 14,929 tokens for 4 steps.
- Verify: focused 2/2; full suite 160 files / 1495 passed / 1 skipped; eval mock 20/20.
- Decision: keep. Future scoreboards can report real tokens (baseline token columns stay 0 = not measured).

## 02:50 — Cycle 4: lesson store prompt-injection hardening (BUG-003)
- Reproduced: writing `.ket/learnings.json` with an arbitrary instruction made `loadLearnings` return it, and `core-loop` put it in the system prompt under "Lessons from past runs (apply these automatically)". A cloned repo could therefore inject instructions.
- Fix: moved the 7 fixed guard templates into `electron/learnings.cjs` (`LESSON_TEMPLATES`, `lessonForGuard`, `isKnownLesson`). `loadLearnings` drops any entry whose text is not a known template; `capture` refuses unknown text. `core-loop.cjs` now imports `lessonForGuard` from `learnings.cjs` instead of keeping its own copy.
- Test: `test/engine/learnings-safety.test.mjs` — poisoned file dropped, known lesson kept, `capture` refuses arbitrary text, and a full `runCoreLoop` with a poisoned `.ket/learnings.json` never sees the poison or the lessons block in its system prompt.
- Verify: focused 13/13 (with prompt-hermes and memory-safety); full suite 161 files / 1498 passed / 1 skipped; eval mock 20/20.
- Decision: keep. This is a prompt-injection fix, not a path-escape fix; path confinement is unchanged.

## 02:55 — Cycle 5: adversarial gateway and shell regression tests
- Probed the tool gateway and shell runner with hostile inputs: `..`, absolute paths, Windows drive paths (`C:\Windows\win.ini`), UNC (`\server\share\x`), NUL bytes, unicode/space filenames, junction escape, missing/wrong-type/extra args, unknown tool, huge write (2 MB), `run_command` cwd escape, 1 ms timeout, 4.5 MB output, silent command, edit twice, write over existing file. All behaved correctly: path escapes blocked (including a directory junction), timeouts clamp to 1–600 s, output capped at 4 MB with `outputTruncated`.
- One wrong expectation in my own new test: I assumed `write_file` could overwrite a file changed on disk. The documented stale-file guard covers both `edit_file` and `write_file`; the test now checks that a stale `write_file` is refused, succeeds after a re-read, and that a never-read existing file can be overwritten. No product code changed.
- Added `test/engine/gateway-adversarial.test.mjs` (5 tests). Full suite 162 files / 1503 passed / 1 skipped; eval mock 20/20.
- Decision: keep (test hardening). No bug found in path confinement.

## 02:58 — Cycle 6: adapter reliability end-to-end (mock HTTP server)
- Probed the live adapter path against a local `node:http` server:
  - 429 with `Retry-After: 0` → 2 requests, reply ok, health failures 0.
  - 500 always → 3 requests (1 + 2 retries), `error:true`, text starts `Error: Connection failed: 500`, health failures 1.
  - 503 always → 3 requests, same shape.
  - 401 always → **1 request** (no retry), clear `401 Unauthorized — check the API key` text, health failures 1.
  - malformed tool-call JSON `"{bad"` → 2 requests; second request contains the repair instruction; final tool call has parsed args `{path:"a.txt"}`.
- All behaviours already correct; added `test/engine/adapter-reliability.test.mjs` (4 tests) so they stay locked.
- Full suite 163 files / 1507 passed / 1 skipped; eval mock 20/20. Decision: keep.

## 03:02 — Cycle 7: stopped turn keeps 2 tool receipts for the next turn
- Probed: Stop after two `read_file` calls returns `aborted: true` from `runCoreLoop` with both `toolResults` and `toolHistory` (roles: assistant call, tool receipt, assistant call, tool receipt).
- `buildHistoryFromSession(..., {includeToolMessages:true})` keeps all 4 (plus user and final assistant) and the next turn's model receives `ALPHA-CONTENT` and `BETA-CONTENT` in tool messages.
- Added `test/engine/tool-history-next-turn.test.mjs`. An early version of my assertion expected 4 `tool` messages; there are 2 tool receipts + 2 assistant tool-call messages, which is the correct OpenAI-compatible shape.
- Full suite 164 files / 1508 passed / 1 skipped; eval mock 20/20. Decision: keep (test hardening).

## 03:06 — Cycle 8: plugin edge cases
- Probed/covered: invalid `plugin.json` (falls back to folder name and still loads skills), skill without frontmatter (folder name, body kept), allowlist naming nothing (0 skills/commands/agents/hooks, `allHooks` still visible for review), hooks OFF by default with no side effect, hook runs only after explicit allow, hanging hook (`timeout_ms: 150`, 10 s command) resolves `ok:false` in well under 2.5 s.
- One test bug of mine: the hook command used nested double quotes; switched to single quotes with forward-slash paths.
- Added `test/engine/plugin-adversarial.test.mjs` (5 tests). Full suite 165 files / 1513 passed / 1 skipped; eval mock 20/20.
- Accepted risk (logged in IDEAS/REPORT): an explicitly enabled hook is a user-trusted shell command and is not sandboxed to the project folder. Default-off + exact-command review is the guard.

## 03:12 — Live prompt-cache measurement (PolyStrata local)
- Direct POST to `http://127.0.0.1:8080/v1/chat/completions`, ~4,000-char stable system prompt, 332 prompt tokens:
  - Cold call: `prompt_ms 892–951`, `cached_tokens 0`, `cache_n 0`, wall ~0.95–1.25 s.
  - Same prompt again (exact messages): `prompt_ms 27–33`, `cached_tokens 331`, `cache_n 331`, wall ~0.08–0.32 s → ~30× faster prefill.
  - Same system prompt but a different final user message: `cache_n 0`, `cached_tokens 0`, `prompt_ms ~950`. PolyStrata did not reuse the shared prefix without its `strata_prefix` / `pin` field, and it ignores llama.cpp's `cache_prompt` (it caches with its own checkpoints, `strata_checkpoint`).
- Consequence: `cache_prompt: true` (sent only to local OpenAI-compatible endpoints) is harmless but does not enable PolyStrata's cache; Ket Code's byte-stable system prompt does not by itself produce cross-turn cache hits on PolyStrata today. Logged in IDEAS: add optional `strata_prefix` pinning when the local server is PolyStrata, only after measuring real eval impact.

## 03:16 — Cycle 9: UI stress + lesson loop tests; docs updated
- Extra tests (no model): `test/ui-stress.test.mjs` (Activity SSR: 500 steps collapsed to a summary, very long unicode/RTL message, failed + running steps) and `test/engine/learnings-loop.test.mjs` (truth-guard fabrication in auto mode stores the fixed lesson in `.ket/learnings.json`; next run prompt contains "Lessons from past runs" + the lesson).
- Test-authoring mistakes fixed: expected SSR length >1000 for 500 folded steps (actual 474 chars: folding works); lesson test needed `mode: "auto"` because the truth guard only runs outside ask mode.
- Docs updated: `CHANGES-V5.15.0.md` hardening section, `docs/ARCHITECTURE.md` (both-down result, lesson allowlist, eval token counting). `IDEAS.md` gained 5 deferred items.
- Fresh-eyes diff review `baseline..HEAD`: product diff is small (index fallback branches, learnings allowlist, critic/frontier stdio, eval token count, comment move); removed one orphan comment in `core-loop.cjs`. No new bug found.

## 03:15–03:41 — Final live eval spread (3 runs per mode, current tree)
- local: 20/20, 20/20, 20/20 → 60/60. Steps 4.65/4.65/4.75 (avg 4.68), tokens 17,870/17,825/18,246 (avg 17,980), seconds 9.31/9.08/11.58 (avg 9.99), fallbacks 0.
- cloud: 20/20, 20/20, 20/20 → 60/60. Steps 5.00/5.10/5.30 (avg 5.13), tokens 30,000/30,535/32,007 (avg 30,847), seconds 8.90/10.03/10.12 (avg 9.68), fallbacks 0.
- hybrid: 20/20, 20/20, 20/20 → 60/60. Steps 5.05/4.80/4.80 (avg 4.88), tokens 30,398/28,796/28,708 (avg 29,301), seconds 9.71/8.30/10.28 (avg 9.43), fallbacks 0.
- Decision: keep. No regression; baseline local 19/20 did not repeat (all 3 final local runs 20/20). No speed gain claimed (same prompt/model, differences within noise).
- Wrote `ops/allday/REPORT.md`. 10 hard tasks / same-session lesson growth, persistence fault injection, Electron window flows and Obscura/ECC are listed as not verified or deferred.
