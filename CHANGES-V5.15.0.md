# 5.15.0

Merge of the Redesign pack with the 5.14.13 project, plus harness hardening.

## Fixed
- **Renderer build was broken**: `src/app.jsx` imported `TimetableView`, which `routine.jsx` does not export.
- **Component CSS never shipped**: CSS imported from components (LiveBlock, the cat) was emitted as `dist/app.css` and then overwritten by the hand-written `app.css`. It is now kept as `dist/components.css` and linked in `index.html` and `check.html`.
- Stop did not reach a running command, and a timed-out `run_command` left child processes running on Windows.
- `grep` searched its own spilled-output cache.

## Added
- `glob` tool; `grep` `include`; `run_command` `timeout_ms`.
- Edit and write results carry `added` / `removed` (and `created`).
- Stale-file guard on `edit_file` / `write_file`.
- Activity timeline wired into the chat (`src/components/Activity.jsx`): folded step groups with `"Show work"` / `"Hide work"` toggle and subtle `tierLabel` / `responseModel` label (no live cat block).
- Hybrid routing strategy (`electron/engine/strategy.cjs`): `auto`, `cloud-first`, `local-first` with lean local worker caps (10 tools, 5 skills / 1,200 chars, no MCP extras) and `pipeline.strategy` selector in Settings → Models.
- Cloud reliability (`electron/engine/cloud-reliability.cjs`): retries on 429/5xx/network honoring `Retry-After` (not 400/401/403), 3-failure / 60s circuit breaker, and one repair retry on malformed JSON tool-call args.
- Prompt caching stability: static system prompt prefix pinned first with `promptPrefixHash` logging; `cache_prompt: true` sent only to local OpenAI-compatible servers (never OmniRoute/cloud).
- Post-edit syntax checks (`electron/engine/post-edit-check.cjs`): non-blocking `node --check` / `py_compile`, optional `tsc --noEmit` behind `agent.postEditCheck`.
- Partial tool-history persistence on mid-turn errors and compact `progress` receipt reconstruction in `electron/engine/history.cjs`.
- Plugin allowlist, `plugins.skillCap` (default 30), default-off hooks with exact command review UI, and `CLAUDE_PLUGIN_ROOT` env in `runPluginHooks`.
- 20-task eval harness (`eval/run.mjs`, `eval/tasks/`, `eval/README.md`) plus docs (`docs/HYBRID.md`, `docs/ECC.md`, `docs/VERIFY-LIVE.md`).
- Tests: `test/engine/harness-tools.test.mjs`, `test/ui-progress-pipeline.test.mjs`, `test/engine/strategy.test.mjs`, `test/engine/hybrid-routing.test.mjs`, `test/engine/tool-history-persist.test.mjs`, `test/engine/cloud-reliability.test.mjs`, `test/engine/post-edit-check.test.mjs`, `test/engine/prompt-cache.test.mjs`, `test/engine/plugin-allowlist.test.mjs`, `test/engine/eval-harness.test.mjs`, `test/ui-activity-leftovers.test.mjs`.

## Hardening (all-day pass, 2026-12-21)
- When both workers fail in a hybrid turn, `runTurn` now returns a normal `ok:false` result with the standard retry message instead of throwing (`electron/engine/index.cjs`). Covered by `test/engine/routing-matrix.test.mjs` (136 rows).
- The lesson store (`electron/learnings.cjs`) now stores and recalls only the seven fixed truth-guard templates. Arbitrary text in `<project>/.ket/learnings.json` can no longer reach the system prompt (`test/engine/learnings-safety.test.mjs`).
- `critic.cjs` and `frontier.cjs` call `git diff` with ignored stdin/stderr, so a non-git workspace prints no git error text (`test/engine/critic-git.test.mjs`).
- `eval/run.mjs` now counts prompt and completion tokens from model replies instead of nonexistent usage events (`test/engine/eval-harness.test.mjs`).
- Added `test/engine/gateway-adversarial.test.mjs`, `test/engine/adapter-reliability.test.mjs`, `test/engine/tool-history-next-turn.test.mjs`, `test/engine/plugin-adversarial.test.mjs`, `test/engine/learnings-loop.test.mjs`, `test/ui-stress.test.mjs`.

## Removed
- `LiveThink` orb spinner, the old `ToolTimeline` ("Finished with errors" row), the duplicate `mockups/cat.js`, the task-card spinning ring (now a pulse).
