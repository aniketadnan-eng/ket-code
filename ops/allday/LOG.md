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
