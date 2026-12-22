# PLAN-KET-UPGRADE

Project: Ket Code (`C:\Users\Aniket\ketcode\ket-zed\tree`)
Specs: AMD Ryzen 9 8940HX, 32 GB RAM, RTX 5060 Laptop GPU
Local model: Qwen 4 35B @ 127.0.0.1:8080
Baseline speed: ~70 tok/s generation, ~900 tok/s prompt processing
Target: ~200 tok/s generation if hardware allows

## Bottlenecks found

1. `electron/engine/core-loop.cjs` `DEFAULT_MAX_TOKENS = 8192` and `electron/engine/adapters.cjs` same. Working context budget small.
2. `electron/providers.cjs`: PolyStrata path forced `enable_thinking: true` whenever tools present (`hasTools` in OR), and bumped `max_tokens` to 4096 when thinking active. Reasoning effort defaulted to "low" for tool calls.
3. `electron/engine/performance.cjs` `reasoningEffortForTurn` returned "low" for coding/task turns, enabling thinking on every local tool step.
4. `electron/engine/critic.cjs` `reviewEdits` ran an extra local LLM call on multi-file diffs, stalling the single local serial slot.
5. `electron/engine/tool-gateway.cjs` `LOCAL_READ_CHAR_BUDGET` and `LOCAL_PERSIST_RESULT_THRESHOLD` were 12000 chars, bloating context.
6. `electron/engine/memory.cjs` profile cap 2000 chars, blind truncation; no typed records, no project scope, no `memory_forget`.
7. `electron/engine/prompt.cjs` inserts chat summary as a pinned system message near index 0, breaking KV cache prefix across turns (compaction notes should append at end).
8. Chat UI lives in `src/` (React); reported ugly; needs OpenCode-style rebuild. Not started.
9. Sessions: storage in `electron/sessions.cjs` + `src/session-state.mjs`; tests exist. Need bug inspection.

## Bugs found in sessions

- To be filled after reading `electron/sessions.cjs` and session tests. (Not yet inspected in this pass.)

## Changes applied (Phase 1, this pass)

- (reverted) `DEFAULT_MAX_TOKENS` kept at 8192 to preserve test contract; chat budget still capped to 1200 by `performance.cjs` for ordinary chat.
- `electron/engine/performance.cjs`: `reasoningEffortForTurn` now returns "off" for coding/task turns unless deep reasoning requested.
- `electron/providers.cjs`: removed `hasTools` from `enableThinking` OR; default reasoning_effort "off"; removed 4096 max_tokens bump.
- `electron/engine/critic.cjs`: skip extra LLM review on single-file edits or small clean diffs.
- `electron/engine/tool-gateway.cjs`: `LOCAL_READ_CHAR_BUDGET` and `LOCAL_PERSIST_RESULT_THRESHOLD` 12000 -> 5000.

## Remaining work (not done)

Phase 1 (partial)
- Cache `/v1/models` probe, skills/plugins/agents discovery, `buildSystemPrompt` per session/workspace hash in `engine/index.cjs`.
- Move compaction/summary notes to end of sliding window in `engine/memory.cjs` / `engine/context.cjs` (preserve KV cache).
- Unify `ENGINE_TOOL_DEFS` and `TOOL_SCHEMAS` (single source) in `engine/tools.cjs` + `engine/schema.cjs`.
- Document `offset`/`limit` on `read_file` schema (already supported in tool-gateway).
- Add strict enum + nested validation with clear error hints in `engine/schema.cjs` / `tool-gateway.cjs`.
- Skip extra LLM repair call when `repairJson` already valid (already guarded).
- Remove `spawn_subagent` -> `spawn_subagents` alias (optional, both exist).

Phase 2 (memory + skills)
- Typed memory records `{id, scope, kind, text, ts, hits, tags}` with project scope.
- Relevance-ranked top-k recall replacing 2000-char truncation.
- `memory_forget` tool.
- `skill_save` tool writing `SKILL.md`.
- Track uses/successes; auto-promote repeated fixes.

Phase 3 (Jarvis feel + UI)
- Rebuild chat UI to OpenCode style in `src/` (keep Ket branding).
- Proactive behaviors, memory-driven suggestions.

Phase 4 (model routing + speed wiring)
- Local Qwen for fast tool steps, cloud for hard reasoning, auto-fallback.
- Web consult / faster fetch wiring; streaming from GPT/Claude.
- Claude multi-account with auto-switch on rate limit.
- Benchmark tok/s before/after.

Phase 5 (sessions + growth)
- Inspect `electron/sessions.cjs` + session tests; fix bugs.
- Auto-promote repeated fixes to skills from session history.

## Speed targets

- Generation: 70 -> ~200 tok/s (needs hardware benchmarking; Qwen 35B on RTX 5060 laptop may not reach 200 with full offload; measure).
- Prompt processing: 900 tok/s baseline; improve via KV cache prefix stability.

## Risks

- Disabling thinking on all tool steps may reduce quality on complex multi-file edits; deep-reasoning keywords (deep/thorough/step-by-step) still trigger xhigh.
- Lowering max_tokens to 2048 may truncate long answers; expanded-answer regex still allows up to configured cap for essay/report requests.
- UI rebuild is large; do in separate pass with design review.
- Claude multi-account auto-switch requires credential storage changes; security review needed.

## Test plan

- Run `npm test` (vitest) after each phase.
- Run `node --check` on edited .cjs files.
- Benchmark: measure tok/s before/after with local Qwen; record in this file.
- No regressions allowed.

## Progress log

- Phase 1 done:
  - `ENGINE_TOOL_DEFS`/`schema.cjs` unified, enum + nested validation with clearer hints.
  - `read_file` schema documents `offset`/`limit`.
  - Prompt cache (`_promptCache`, max 32) in `prompt.cjs`; probe cache in `adapters.cjs`; discovery cache keyed by workspace/home/config + dir mtimes in `index.cjs`.
  - Thinking no longer forced by tools alone; default tools reasoning_effort `low` (explicit off disables); summary/compaction notes append at end (KV cache prefix stability).
- Phase 2 done:
  - Typed memory records (`id`, `scope global|project`, `kind fact|preference|project`, `text`, `ts`, `hits`, `successes`, `tags`) in `electron/tools.cjs` + `electron/engine/memory.cjs`; global `<dataDir>/memory.json`, project `<project>/.ketcode/memory/records.json`; legacy format read compatibly.
  - Relevance-ranked top-k recall with `memory_read` query support; `memory_write` accepts kind/scope/tags; `memory_forget` tool added.
  - `skill_save` tool (YAML frontmatter SKILL.md), skill usage/success stats in `.usage.json` with match boosting.
- Phase 3 done:
  - OpenCode-style chat refresh in `src/app.css` (flat near-black canvas, hairline borders, mono tool cards, quiet chrome), empty-state suggestion cards + hint in `src/app.jsx`; Ket branding/classes preserved; renderer rebuilt.
- Phase 4 done:
  - Verified routing layer present (classifyIntent/pickWorker/routeRole; hybrid-routing tests pass).
  - Claude multi-account: Keystore `accounts[]` + `activeAccount`, encrypted extra keys, `listAccounts/addAccount/removeAccount/selectAccount`, IPC/preload `models:accounts*`, Models page Keys panel; `providers.completeWithFallback` rotates account on 429; `cloud-pool.dispatchWorkerTask` tries all account keys before next provider.
  - Benchmark: local Qwen at 127.0.0.1:8080 NOT reachable at test time (`UNREACHABLE: Unable to connect to the remote server`) -> tok/s before/after NOT MEASURED.
- Phase 5 done:
  - `electron/sessions.cjs` `save()` merges prev+incoming so chatUrl/summary/permissionMode/custom flags survive partial saves; added `all()`.
  - `electron/engine/growth.cjs`: promotes repeated successful multi-tool fixes across 3+ chats into project/global skills (ledger `.promoted.json`, secret checks via `saveSkill`); hooked off-turn in `main.cjs` (~10 min throttle).

## Final verification

- `npx vitest run --reporter=dot`: 171 files passed, 1770 passed | 1 skipped (1771), 92.76s.
- `npm run build:renderer`: OK (dist/app.js 418.5kb, dist/app.css 92.9kb).
- New tests: `test/keystore-accounts.test.mjs`, `test/growth-sessions.test.mjs`, `test/memory-skills-upgrade.test.mjs`.
- `node --check` passed on all edited `.cjs` files.

## Remaining risks

- No live local-model tok/s benchmark because endpoint 127.0.0.1:8080 was down.
- Auto-skill promotion writes to project `.ketcode/skills` (or global if no project) and could create low-value skills from noisy repeated chats; throttled + ledger-guarded, disable by not calling growth hook if unwanted.
- Multi-account rotation stores extra keys in same encrypted `models.json`; providers using non-fallback direct `complete` rely on cloud-pool rotation only.
- UI refresh is CSS override layer; full component redesign not done.
## Comparison with downloaded ketcode-5.15.0-upgraded.zip (Dec 22 2026)

Compared the downloaded zip with this tree (which is already at commit 9f028e9, a superset).

Found in the download but already present here (no action):
- Typed memory records, project scope, relevance recall, memory_forget: here in `engine/memory.cjs`; there in `engine/records.cjs` (module split only).
- skill_save + usage tracking + repeated-fix capture: here in `engine/skills.cjs` + `engine/growth.cjs`; there in `engine/skill-save.cjs`.
- glob tool, grep include, run_command timeout_ms, stale-file guard, added/removed counts, components.css shipping.
- OpenCode-style empty state (cat, suggestion cards, memory hint) and tool-progress/transcript clean-up.

Only real gap found and applied:
- Added `src/opencode.css` (OpenCode visual layer: flat near-black, hairline borders, mono tool cards, compact input).
- Linked it in `src/index.html` and in `scripts/build-renderer.cjs` output (index/check html).

Kept all current features (multi-account keys, account UI, growth/session fixes) on top of the new look.

Checks: `npm run build:renderer` OK; `npx vitest run` 171 files, 1770 passed, 1 skipped.
