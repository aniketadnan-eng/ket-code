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

## Benchmark (measured 2026-12-22, live)

Model loaded: `swift-qwen4-35b-a3b-gsq-rco-iq3_xxs` (n_ctx 65536, speculative draft active).

- Run 1 (3-sentence essay, default reasoning): 51.2 tok/s generation (267 tok in 5.2 s), 75.9 tok/s prompt (79 tok in 1.04 s). Draft acceptance 135/220.
- Run 2 (10-item list, reasoning_effort low): 57.3 tok/s generation (138 tok in 2.4 s), 64.2 tok/s prompt. Draft acceptance 81/128.

Note: measured on a short prompt (66-79 tokens). 200 tok/s target is NOT met by this quant on this laptop; ~50-60 tok/s is the realistic band with spec-decoding. KV prefix-stability changes still help longer sessions via prompt caching, not raw gen speed.
Decision: keep `spawn_subagent` singular alias — it is wired in engine/index.cjs, schema.cjs, subagent.cjs, tool-gateway.cjs, tools.cjs and gives backward compatibility for models emitting the singular name (plan listed removal as optional).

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
- Phase 3 done (ketcode-5.15.0-ui2 UI applied over this tree):
  - `src/app.jsx` + `src/app.css` + `src/tokens.css` + `src/opencode.css` + `src/components/Activity.*` + `src/progress-steps.mjs` from ui2: one rounded chat bar (attach, model picker, mic, send), Plan/Ask/Auto + add/edit model + Loop behind the ... button, sidebar New chat -> 4 modes -> chats, centred chat title, tool steps folded into one quiet line, calm neutral palette.
  - Tree backend kept: multi-account keys panel (`src/models.jsx` + acct CSS), growth promotion, responseModel/tierLabel line under the reply, step `at` offsets, newer self-check.
  - `src/components/cat/cat.js`: window guard so Activity can render in node tests.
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

## Benchmark (measured 2026-12-22, live)

Model loaded: `swift-qwen4-35b-a3b-gsq-rco-iq3_xxs` (n_ctx 65536, speculative draft active).

- Run 1 (3-sentence essay, default reasoning): 51.2 tok/s generation (267 tok in 5.2 s), 75.9 tok/s prompt (79 tok in 1.04 s). Draft acceptance 135/220.
- Run 2 (10-item list, reasoning_effort low): 57.3 tok/s generation (138 tok in 2.4 s), 64.2 tok/s prompt. Draft acceptance 81/128.

Note: measured on a short prompt (66-79 tokens). 200 tok/s target is NOT met by this quant on this laptop; ~50-60 tok/s is the realistic band with spec-decoding. KV prefix-stability changes still help longer sessions via prompt caching, not raw gen speed.

Decision: keep `spawn_subagent` singular alias — it is wired in engine/index.cjs, schema.cjs, subagent.cjs, tool-gateway.cjs, tools.cjs and gives backward compatibility for models emitting the singular name (plan listed removal as optional).

## Remaining risks

- No live local-model tok/s benchmark because endpoint 127.0.0.1:8080 was down. (RESOLVED 2026-12-22: server reachable, benchmarked at ~51-57 tok/s gen / ~64-76 tok/s prompt — see Benchmark section.)
- Auto-skill promotion writes to project `.ketcode/skills` (or global if no project) and could create low-value skills from noisy repeated chats; throttled + ledger-guarded, disable by not calling growth hook if unwanted.
- Multi-account rotation stores extra keys in same encrypted `models.json`; providers using non-fallback direct `complete` rely on cloud-pool rotation only.
- UI refresh is CSS override layer; full component redesign not done.
## Hardware + Basalt live review (2026-12-23, Basalt v0.11.0, swift-qwen4, ctx 32768)

Live checks on the current machine (RTX 5060 Laptop 8 GB, Ryzen 9 8940HX, 32 GB RAM):

- GPU under load: 1912-2422 MHz core (max 3090), 11001 MHz memory (idle 9001), 22-28 W of 95 W limit, 49-52 C. No power or thermal limit. Offsets are not the bottleneck.
- nvidia-smi reports `display_active: Enabled` on the RTX. If the internal panel is not fully on the iGPU, check Legion Toolkit dGPU mode; that costs VRAM.
- Basalt load: weights cuda0=5.0 GiB, ram=13.9 GiB, kv=0.3 GiB, vram_free=821 MiB. Load log warned: 612 experts on SSD (1.0 GiB) because free RAM was ~1-2 GB (browser, opencode, Freebuff, Hermes open). Closing apps before a local session reduces this spill.
- Prose, thinking off: 47 tok/s cold -> 70-79 tok/s warm (58-71 tokens).
- Tool call JSON, thinking off: 20 tok/s cold -> 72-128 tok/s warm; thinking low: 27 -> 101-136 tok/s warm. Both returned a correct `read_file` call once warm.
- Prefill: 8255 tokens cold in 3.86 s (2141 tok/s); same prefix next turn hit cache 8250/8279 tokens in 0.43 s (prefix KV cache works).
- One cold tool call with thinking off answered in prose instead of calling the tool. Keep `reasoning_effort: low` for coding/tool turns; keep `off` for simple chat.

Coding-session alignment applied:
- `electron/engine/context.cjs`: `LOCAL_PROMPT_BUDGET_TOKENS` 16384 -> 20480 to match Basalt `--max-context 32768 --kv-resident 20480` (leaves ~8K for the reply).
- `KetCode/models.json` local entry: model alias `swift-qwen4-35b-a3b-gsq-rco-iq3_xxs` -> `swift-qwen4`; explicit `contextTokens: 32768`.
- `C:\Basalt\basalt-v0.11.0-windows-x64\run-swift-basalt.bat`: `--kv-resident 16384` -> `20480` (runtime was already reporting 20480).
- Startup shortcut `Basalt Swift-Qwen4.lnk` exists (target = run-swift-basalt.bat, minimized). Basalt was not running at check time; it was started manually and is now warm.
