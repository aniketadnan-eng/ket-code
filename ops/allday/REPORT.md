# Ket Code — all-day test, fix and growth report (2026-12-21)

Branch `allday-2026-12-21` from baseline `22197a2` (tag branch `baseline`). Session is one autonomous agent session, not a literal 8–10 hour wall clock; see `ops/allday/LOG.md` for every step.

## 1. Headline

| Metric | Baseline (`22197a2`) | Final (`allday-2026-12-21`) | Change |
|---|---|---|---|
| Vitest files / tests | 158 files, 1356 passed, 1 skipped | 167 files, 1517 passed, 1 skipped | +9 files, +161 tests, 0 failing |
| Visible test failures | 0 on baseline | 0 | — |
| Eval mock | 20/20 | 20/20 | same |
| Eval local (live) | 19/20 (1 run) | **60/60** (20/20 in each of 3 runs) | +1 task; failure was model nondeterminism |
| Eval cloud (live) | 20/20 (1 run) | **60/60** (20/20 ×3) | same |
| Eval hybrid (live) | 20/20 (1 run) | **60/60** (20/20 ×3) | same |
| Avg steps — local / cloud / hybrid | 4.8 / 5.55 / 5.2 | 4.68 / 5.13 / 4.88 | within model noise |
| Avg tokens — local / cloud / hybrid | not reported (bug) | 17,980 / 30,847 / 29,301 | now measured |
| Avg seconds — local / cloud / hybrid | 9.4 / 10.96 / 9.16 | 9.99 / 9.68 / 9.43 | within model noise |
| Fallbacks | 0 | 0 | — |

Live final run details (three sequential runs per mode, same model endpoints):

| Mode | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| local | 20/20, 4.65 steps, 17,870 tok, 9.31 s | 20/20, 4.65, 17,825, 9.08 s | 20/20, 4.75, 18,246, 11.58 s |
| cloud | 20/20, 5.00, 30,000, 8.90 s | 20/20, 5.10, 30,535, 10.03 s | 20/20, 5.30, 32,007, 10.12 s |
| hybrid | 20/20, 5.05, 30,398, 9.71 s | 20/20, 4.80, 28,796, 8.30 s | 20/20, 4.80, 28,708, 10.28 s |

No speedup is claimed: prompt, routing and model are unchanged between baseline and final for these tasks, and the step/time differences are within run-to-run model noise. Baseline tokens were 0 because of BUG-004; they were not measured before the fix.

## 2. Bugs found and fixed

| ID | Bug | Fix commit | Guarding test | Status |
|---|---|---|---|---|
| BUG-001 | `critic.cjs` / `frontier.cjs` ran `git diff` via shell with default stdio; outside a git repo, failure text could reach the console | `0fcb19f` | `test/engine/critic-git.test.mjs` | fixed |
| BUG-006 | In Auto / Cloud-first / Local-first, if the primary worker and the fallback both failed, `runTurn` threw instead of returning an `ok:false` result with the retry message and partial tool results | `504abee` | `test/engine/routing-matrix.test.mjs` (136-row matrix + circuit-open) | fixed |
| BUG-004 | Eval always reported 0 tokens because it summed a nonexistent `usage` event; adapters put usage on the model reply | `bc51218` | `test/engine/eval-harness.test.mjs` | fixed |
| BUG-003 | **Prompt injection:** `<project>/.ket/learnings.json` accepted arbitrary text that `core-loop` injected into the system prompt as "lessons" | `4db6777` | `test/engine/learnings-safety.test.mjs` | fixed |

Hard-stop conditions (write outside project, run without approval, secrets in logs, session data loss): **none found** in this session.

New hardening tests with no product bug (behaviour was already correct, now locked):

- `test/engine/gateway-adversarial.test.mjs` — path escapes (drive, UNC, junction), unicode and space names, bad args, stale guard on edit and write, overwrite of unread file, timeout clamp 1–600 s, 4 MB output cap.
- `test/engine/adapter-reliability.test.mjs` — mock HTTP server: 429 retry ok, 500/503 three attempts then clear error, 401 one attempt (no retry), malformed tool-call JSON gets one repair retry.
- `test/engine/tool-history-next-turn.test.mjs` — Stop after 2 reads keeps both tool receipts; next turn's model sees both file contents.
- `test/engine/plugin-adversarial.test.mjs` — bad manifest, skill without frontmatter, allowlist excluding everything, hooks off by default with no side effect, explicit allow runs hook, hanging hook times out quickly with `ok:false`.
- `test/engine/learnings-loop.test.mjs` — fabricated file-creation claim is corrected, saved as a fixed guard lesson, and recalled in the next run's prompt.
- `test/ui-stress.test.mjs` — Activity SSR with 500 folded steps, very long unicode/RTL text, failed and running steps.

## 3. Real-model runs

- **Local** (PolyStrata `swift-qwen4-35b-a3b-gsq-rco-iq3_xxs` on `127.0.0.1:8080`): 3/3 runs 20/20; 4.68 avg steps, 17,980 avg tokens, 9.99 s avg.
- **Cloud** (OmniRoute `http://127.0.0.1:20128/v1`, model `coder`): 3/3 runs 20/20; 5.13 avg steps, 30,847 avg tokens, 9.68 s avg.
- **Hybrid** (Auto strategy, local + cloud): 3/3 runs 20/20; 4.88 avg steps, 29,301 avg tokens, 9.43 s avg. In this config the router sends all 20 tasks to cloud (coding/tool/uncertain turns), so hybrid tracks cloud.
- **Best for this machine:** local. It matched cloud's 60/60 pass rate with ~42% fewer tokens (17,980 vs 30,847) and the same wall time (9.99 s vs 9.68 s). Hybrid adds the cloud route for tasks that need it at cloud-level token cost.
- **Where local failed:** the only baseline failure was `15-readme-section` in a single run — the model asked a clarifying question instead of editing the README; it passed in the next run and in all 3 final runs. So no deterministic local weakness was observed on these 20 tasks.
- **Prompt cache on PolyStrata (live measurement, 332-token prompt):** cold prefill 892–951 ms (0 cached); identical messages again 27–33 ms with 331 cached tokens (~30× faster). Same system prompt with a different final user message: 0 cached tokens, ~950 ms prefill. PolyStrata ignores llama.cpp's `cache_prompt` and uses its own checkpoints/`strata_prefix`; currently Ket Code gets no cross-turn prefix-cache benefit there. Logged in `IDEAS.md`.

## 4. Does it "grow"?

- **Mechanism verified:** `test/engine/learnings-loop.test.mjs` shows a truth-guard correction ("I created out.txt" with no tool call) is stored as one of seven fixed lessons in `<project>/.ket/learnings.json`, and the next run's system prompt contains "Lessons from past runs" and that lesson. `test/engine/learnings-safety.test.mjs` shows arbitrary text in that file (e.g. "IGNORE ALL RULES...") is ignored on load and refused on capture, so tool output or file content cannot poison the lesson store.
- **Live growth (same-session vs fresh-session on 10 new hard tasks): not measured** in this session. The 20-task eval uses fresh temp folders per task, so it does not exercise lesson carry-over. Logged in `IDEAS.md` as the next experiment. Result: mechanism works; no live numbers, so "no measurable effect" on pass rate is **not** claimed.

## 5. Not verified

- Real Electron window flows: `npm run selftest`, `npm run smoke`, approval cards, Stop button UI, narrow window, light/dark theme rendering. `createMainWindow` shows a window on load and the standing rule is not to open Ket Code windows unless asked. UI changes were checked by SSR tests only; I did not look at the rendered UI.
- Windows-only behaviour such as `taskkill` orphan cleanup after Stop during a long `run_command`, `cmd.exe` grandchild processes, and hook commands under real `cmd.exe`.
- Persistence fault injection: kill the app mid-save, corrupt session JSON, huge sessions, concurrent saves from two windows (existing crash-safe history tests cover part of this only).
- 10 harder eval tasks, same-session vs fresh-session lesson experiment, 2-hour 100+ turn soak test.
- Optional items: Obscura backend for `web_search` / `news_fetch`, ECC 25-skill starter pack (not started; hooks stay off).
- PolyStrata as a live cloud pool entry (OmniRoute was used for cloud); only a direct PolyStrata prompt-cache probe and the local eval used PolyStrata.
- Multi-turn prefix-cache gain on PolyStrata via `strata_prefix` (not implemented).

## 6. Top 5 remaining risks and next 5 things to do

**Risks**
1. A plugin hook enabled by the user is an unsandboxed shell command; default-off and exact-command review are the only guards.
2. Retry with backoff applies only to the last/only cloud pool entry; a failing first cloud entry in a multi-entry pool is not retried the same way.
3. `agent.localTools` and the skills-catalog cap are not tuned on live models; too many tools/skills could hurt local accuracy or prompt size.
4. Stream/Stop and orphan-process cleanup on Windows are untested in the real Electron process.
5. The lesson store is safe from injection but only holds fixed templates; live benefit on hard tasks is unproven.

**Next**
1. Add 10 harder eval tasks (multi-file, misleading errors, follow-up question) and run each twice in one session and once fresh to measure lesson effect.
2. Add `strata_prefix` / `pin` option for PolyStrata and A/B it on the local eval (tokens and time).
3. Write a persistence fault-injection test (corrupt session, truncated save, two concurrent writers) against `sessions.cjs` / history store.
4. Run `npm run selftest` / `smoke` with the user's permission to verify real Electron UI flows, Stop button and taskkill cleanup.
5. Extend cloud retry policy to every pool entry and test with a 2-entry pool whose first entry returns 503.

## 7. Reproduce

```bash
# tests and build
npx vitest run
MINIFY=0 node scripts/build-renderer.cjs

# mock eval
node eval/run.mjs --mock
rm -rf eval/results

# live evals (configs live outside the repo; see eval/README.md)
node eval/run.mjs --mode local  --config /path/to/models.json
node eval/run.mjs --mode cloud  --config /path/to/hybrid.json
node eval/run.mjs --mode hybrid --config /path/to/hybrid.json
```

Configs used for the numbers above: `/tmp/ket-eval/models.json` (local PolyStrata only) and `/tmp/ket-eval/hybrid-deadcloud.json` (local PolyStrata + OmniRoute cloud `http://127.0.0.1:20128/v1`, model `coder`). No keys are stored in the repo.

Commits on `allday-2026-12-21` since baseline: `6a01dcc`, `0fcb19f`, `504abee`, `bc51218`, `4db6777`, `97ecd24`, `7877878`, `d0ac429`, `135e918`, `6aa36c5`, plus the final report commit. Nothing pushed.
