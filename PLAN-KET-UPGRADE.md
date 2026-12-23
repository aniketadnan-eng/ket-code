# PLAN-KET-UPGRADE

Project: Ket Code (`C:\Users\Aniket\ketcode\ket-zed\tree`)
Specs: AMD Ryzen 9 8940HX, 32 GB RAM, RTX 5060 Laptop GPU
Local model: Swift-Qwen4 on Basalt at `http://127.0.0.1:8080/v1`
Baseline speed: ~70 tok/s generation, ~900 tok/s prompt processing (older 64K run)
Target: ~200 tok/s generation if hardware allows

## Bottleneck audit (Phase 1 files)

1. `electron/providers.cjs`
   - `fetchModels` hit `/v1/models` on every call with no cache; no default local model.
   - PolyStrata sampling forced `reasoning_effort: "low"` + `enable_thinking: true` whenever tools were attached.
   - Thinking-active requests silently raised `max_tokens` to at least 4096, overriding the caller budget.
   - `cache_prompt: true` was already present for local OpenAI requests (kept).
2. `electron/engine/performance.cjs`
   - `budgetForTurn` fallback was 4096.
   - `reasoningEffortForTurn` returned `"off"` for ordinary chat, `"low"` for every coding/task step, and `"xhigh"` for deep phrases.
3. `electron/engine/core-loop.cjs`
   - `DEFAULT_MAX_TOKENS = 8192` and default `reasoningEffort = "low"` inflated every local step.
   - Summary/compaction already appended at the end of the window (kept for KV prefix stability).
4. `electron/engine/critic.cjs`
   - Extra local LLM review could run on single-file edits and stall the single local serial slot.
5. `electron/engine/index.cjs`
   - Plugins/skills/agents/commands discovery re-read disk on every setup call.
   - System prompt rebuild happened per call without memoization.
6. `electron/engine/adapters.cjs`
   - `DEFAULT_MAX_TOKENS = 8192`; default effort `"low"`; `enable_thinking` was true unless effort was `"off"`.
   - Local pool entries required an explicit model; generic aliases were not resolved from `/v1/models`.
   - `callLocal` defaulted to model `"qwen"`.
   - Malformed JSON repair path could be mistaken for needing another LLM call (verified `repairJson` success already skips it).
7. `electron/engine/tools.cjs`
   - Canonical subagent tool lacked nested schema detail for `agents[]` (`tier` enum, required `prompt`).
   - `read_file` needed `offset`/`limit` documented in the advertised schema.
8. `electron/engine/schema.cjs`
   - `fromInputSchema` copied only top-level `type`/`enum`/`items` and dropped nested object `properties`/`required`.
   - Validation needed strict nested enum/type hints and nested required checks.
9. `electron/engine/tool-gateway.cjs`
   - Local read and persisted-result budgets were 12000 chars, bloating local context.

## Five-phase upgrade plan

### Phase 1 - Speed + tools (done this pass)
- Default local endpoint/model to `http://127.0.0.1:8080/v1` + `swift-qwen4` with `cache_prompt: true`; auto-detect via cached `/v1/models` when missing/generic/default.
- Stop forcing thinking: local tool/task steps default to `reasoning_effort: "none"` + `enable_thinking: false`; casual/short chat uses `"low"`; explicit multi-file planning/debugging uses `"medium"`; explicit deep/thorough requests use `"high"`; explicit `"off"`/`"none"` disables.
- Never inflate `max_tokens` for thinking; lower `DEFAULT_MAX_TOKENS` from 8192 to 2048 and performance fallback from 4096 to 2048.
- Critic auto-skips the extra local LLM review on clean single-file edits or verified/small syntax-clean diffs.
- Cache `/v1/models` probes (`fetchModels` 60 s success / 10 s failure TTL), plugin/agent/skill discovery (`_discoveryCache` + directory mtimes), and `buildSystemPrompt` per session/workspace inputs (`_promptCache`); keep summary/compaction notes at the end.
- Generate `TOOL_SCHEMAS` from `ENGINE_TOOL_DEFS`; advertise canonical `spawn_subagents` (keep singular alias for compatibility); document `read_file` `offset`/`limit`; recursively preserve/validate nested schemas with strict enum + type hints; no extra LLM repair call when `repairJson` succeeds; duplicate keys in tool-call JSON arguments collapse to the last value during normalization.
- Lower `LOCAL_READ_CHAR_BUDGET` and `LOCAL_PERSIST_RESULT_THRESHOLD` from 12000 to 5000 chars with `next_offset` hints.
- Local tool result JSON is serialized from parsed objects, so duplicate keys are stripped from model-visible tool call/output JSON.

### Phase 2 - Memory + skills (done prior)
- Typed memory records `{id, scope, kind, text, ts, hits, successes, tags}`; global/project stores.
- Relevance-ranked top-k recall, query support, `memory_forget`.
- `skill_save` writes `SKILL.md`; usage/success stats boost matching skills.

### Phase 3 - Jarvis feel + UI (done prior)
- OpenCode-style chat bar, modes, sidebar, folded tool steps, calm palette, models/keys panel.
- Activity/cat components with node-test guards.

### Phase 4 - Model routing + speed wiring (done prior)
- Hybrid routing layer (classify intent, pick worker, route role) with tests.
- Claude multi-account rotation in keystore/providers/cloud-pool.
- Live local Basalt benchmark recorded below; 200 tok/s target not reachable on this quant/laptop.

### Phase 5 - Sessions + growth (done prior)
- `electron/sessions.cjs` merge-on-save + `all()`.
- `electron/engine/growth.cjs` promotes repeated successful multi-tool fixes to project/global skills (throttled, ledger-guarded).

## Current local defaults

- URL/model: `http://127.0.0.1:8080/v1`, model `swift-qwen4` (or `/v1/models` auto-detected), `cache_prompt: true`.
- Token ceiling: `2048` default (`adapters.cjs`, `core-loop.cjs`, `performance.cjs`).
- Tool/task steps: `reasoning_effort: "none"`, `enable_thinking: false`.
- Casual/short chat: `reasoning_effort: "low"`.
- Explicit multi-file planning/debugging: `reasoning_effort: "medium"`.
- Explicit deep/thorough/step-by-step: `reasoning_effort: "high"`.
- No forced minimum `max_tokens`; caller budget is preserved.
- Local read/persist budget: 5000 chars with continuation hint.

## Bugs found in sessions

- Fixed prior pass: partial saves overwrote `chatUrl`/`summary`/permission flags; `save()` now merges previous + incoming and `all()` lists sessions.

## Benchmark history

Measured 2026-12-22 (live, 64K context, speculative draft active):
- Model: `swift-qwen4-35b-a3b-gsq-rco-iq3_xxs`.
- Run 1 (3-sentence essay, default reasoning): 51.2 tok/s generation (267 tok in 5.2 s), 75.9 tok/s prompt.
- Run 2 (10-item list, reasoning_effort low): 57.3 tok/s generation (138 tok in 2.4 s), 64.2 tok/s prompt.

Measured 2026-12-23 (Basalt v0.11.0, `swift-qwen4`, ctx 32768, RTX 5060 Laptop 8 GB):
- Prose thinking off: 47 tok/s cold -> 70-79 tok/s warm.
- Tool call JSON thinking off: 20 tok/s cold -> 72-128 tok/s warm; thinking low: 27 -> 101-136 tok/s warm.
- Prefill: 8255 tokens cold in 3.86 s (~2141 tok/s); same prefix next turn hit cache 8250/8279 tokens in 0.43 s.
- Coding-session alignment: `LOCAL_PROMPT_BUDGET_TOKENS` 16384 -> 20480; local entry alias `swift-qwen4`; Basalt `--kv-resident 20480`.
- Note: one cold tool call with thinking off answered in prose instead of calling the tool; explicit `"low"` still enables thinking when a caller chooses it.

## Risks

- Disabling thinking on default local tool steps may reduce quality on complex edits; explicit planning/debugging/deep prompts still select medium/high.
- Lower 2048 default may truncate long answers; expanded-answer regex still allows configured cap for essay/report requests, and callers can pass larger `maxTokens`.
- Pre-existing web consult test failures (`patch11`, `patch12`, `web-ai-retest`, `webstream5s`) are in untouched `electron/webconsult.cjs` behavior and remain open outside Phase 1.
- UI refresh is a CSS/override layer, not a full component redesign.

## Verification

- `node --check` passed on edited `.cjs` files.
- `npx vitest run --reporter=dot`: 172 files total, 168 passed, 4 failed (pre-existing webconsult tests above); 1778 tests passed, 4 failed, 1 skipped (1783 total).
- Focused Phase 1 suite `test/phase1-speed-tools.test.mjs`: 9/9 passed.
- Startup shortcut `C:\Users\Aniket\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup\Basalt Swift-Qwen4.lnk` verified: target `C:\Basalt\basalt-v0.11.0-windows-x64\run-swift-basalt.bat`, working dir `C:\Basalt\basalt-v0.11.0-windows-x64`, window style 7.

## Final verification (historical prior pass)

- `npx vitest run --reporter=dot`: 171 files passed, 1770 passed | 1 skipped (1771).
- `npm run build:renderer`: OK.
- `node --check` passed on edited `.cjs` files.

## 2026-12-23 — Agent review, Qwen tool calls, vision, life-OS plan

### What other agents do better for Qwen
- **OpenCode**: typed tools with input/output schemas, per-model tool policy, durable tool-call ids, permissions and loop detection. Good general harness for Qwen4.
- **Qwen Code**: built for Qwen. Parses Qwen XML tool calls, lazy tool loading, subagents with tool allowlists, auto-memory, skills. Its XML fallback is the main thing Ket Code lacked.
- **Ket Code**: keep the current engine and safety stack. Copy model-specific tool lists (fewer tools for local Qwen) and the XML fallback.

### Changes made
- `electron/engine/parse.cjs`: parses Qwen4 XML tool calls (`<tool_call><function=name><parameter=k>v</parameter></function></tool_call>`) in text replies and in the stream filter. Text stays clean.
- `src/models.jsx`: model dialog now has a **Vision — Can read images** switch, saved as `supportsVision`. Saved models show a Vision badge.
- Runtime `models.json`: local `qwen` entry set to `supportsVision: false` because Basalt reports `input_modalities: ["text"]`.

### Hardware / models / browser
- Qwen4-35B-A3B NVFP4 is 34.4 GB on disk. With 8 GB VRAM and 32 GB RAM it spills experts to SSD when other apps are open. Close Zen/opencode/Hermes before local sessions.
- Lower-bit option: 2-bit IQ2_XXS (~12 GB weights) fits RAM better but loses quality; keep NVFP4 if cloud does hard work.
- Helium uses about 1.0 GB RAM vs Zen 1.9–3.0 GB. Use Helium on Windows for local-model sessions.
- Linux dual boot does not add VRAM or RAM. Use it only for vLLM/training. CachyOS or Fedora (glibc 2.38+) if used; WSL2 is the middle path.

### Ket life-OS direction (not built yet)
- Keep one engine, add coach modes: Chess (board + puzzle queue + local Elo record), Quiz (interview / IQ / course + spaced repetition), Therapy talk (CBT-style, safety escalation, no diagnosis).
- All personal talk stays local; cloud generates chess puzzles/course banks from a redacted brief only.
- Store progress in local typed memory: `chess_elo`, `puzzle_history`, `course_topics`, `interview_drills`, `therapy_preferences`.
- Tools: `chess_puzzle`, `elo_update`, `quiz_ask`, `quiz_grade`, `therapy_reflect`. The model calls tools; deterministic code keeps score.

### Local-first talker + cloud worker vs current hybrid
- User idea: local fast model talks and makes tool calls; cloud is a subagent. Best privacy and low latency.
- Risk: small local models fail multi-step tool calls and need long context.
- Current hybrid: local gate/chat, cloud for heavy work, local fallback. Better for hard coding now.
- Best mix: local model is the only conversational face and privacy gate. It calls a `cloud_task` tool with a redacted brief. Deterministic tools keep state. Cloud only does heavy planning/code/puzzle generation.
