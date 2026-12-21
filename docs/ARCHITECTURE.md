# Ket Code architecture (as of 5.15.0)

One local Windows desktop app with four modes: **Ket Code** (the only agent), **Ket Study**, **Ket Talk**, **Ket Routine** (normal screens).
It is not a cloud service and not a model: it talks to models you pick (cloud or local), gives them tools, and runs those tools on your PC.

## Built from
- Shell: Electron 33, main process in CommonJS (`electron/main.cjs`). No auto-update, no telemetry.
- UI: React 18 in `src/`, bundled by esbuild (`scripts/build-renderer.cjs`) into `dist/app.js`. CSS imported by components is emitted as `dist/components.css`.
- Data: local, in `%LOCALAPPDATA%\KetCode`. API keys live in the OS credential store.
- Engine: `electron/engine/`.

## One turn
1. `runTurn` (`engine/index.cjs`). The router (`router.cjs`) picks chat / clarify / task and marks `uncertain` when regex misses (attachments, code fences, explicit paths, and prior tool history force `task`).
2. Setup: skills (with `plugins.allow` and `plugins.skillCap` filtering; hooks default OFF), plugin commands, profile, memory, and role models (chat, planner, coder, local, verifier).
3. Strategy (`engine/strategy.cjs`): `auto` sends confident greetings to Local and coding/tool/uncertain turns to Cloud (fallback: lean Local). `cloud-first` prefers Cloud with Local fallback. `local-first` keeps legacy Local-first + two-model orchestration. If the primary worker and its fallback both fail, the turn returns `ok:false` with the standard retry message and keeps any partial tool results; it never throws.
4. Tool loop (`core-loop.cjs`): model call, tool calls, results back, repeat until an answer or the step limit (Settings default 50; engine fallback 10; cap 100). Static system prompt prefix is kept byte-identical for KV caching and logged via `prompt_prefix`.
5. Tool gateway (`tool-gateway.cjs`) is the only place tools run. Order: parse and coerce args, schema check, path confinement, stale-file guard, pre-tool hook, permission policy (`policy.cjs`), checkpoint before mutations, execute, non-blocking post-edit syntax check (`post-edit-check.cjs`), spill oversized output to `.ketcode/cache`, post-tool hook.
6. Guards: `breakers.cjs` and `verify-state.cjs` (no "file created" or "tests pass" without a matching tool result; repeat-call, failure-streak, identical-result and A-B-A-B cycle steers). `critic.cjs` and `frontier.cjs` check the diff and run rescue passes on real stall signals. Grounding corrections save one of seven fixed lesson templates in `learnings.cjs`; only those templates are ever loaded back into the prompt, so a project's `.ket/learnings.json` cannot inject instructions.
7. Output events stream to the UI. Partial `toolResults`/`toolHistory` survive mid-turn errors and compact `progress` entries rebuild tool receipts on resume.

Every model call goes through `adapters.cjs` (OpenAI, Anthropic, Gemini formats, native tool calling, streaming, cloud retry/backoff/Retry-After, circuit breaker, and one-shot malformed tool-call JSON repair via `cloud-reliability.cjs`). `cache_prompt: true` is sent only to local OpenAI-compatible endpoints, never to OmniRoute or remote cloud.

## Tools
Core (`engine/tools.cjs`): `read_file`, `edit_file`, `write_file`, `list_dir`, `glob`, `grep`, `run_command`, `study_repo`, `task_plan`, `memory_profile`, `memory_write`, `memory_read`, `search_chats`, `load_skill`, `web_consult`, `web_search`, `news_fetch`, `plan_task`, `spawn_subagents`, `summarize_context`. Extra handlers in `index.cjs`: `computer_use`, `clean_laptop`, `pc_maintenance`. Plugin MCP servers add more.

- `edit_file` tries an exact match, then a line-ending-normalised match, then a trailing-whitespace-tolerant match. Models that send `edits` with line hashes go through `hashline.cjs`. It reports `added` / `removed` line counts.
- `run_command` (`engine/shell.cjs`) kills the whole process tree on timeout (`timeout_ms`, default 120 s, max 600 s) and on Stop, caps buffered output, and reports `timedOut` / `aborted`.
- A file that changed on disk after the model read it is not overwritten: the edit fails with `stale: true` and the model re-reads.
- `grep` takes `include`; `glob` and `grep` skip `.git`, `node_modules`, `dist`, `build`, `.ketcode`, `coverage`.

## Permissions
Plan = read-only. Ask = approval card per change. Auto = run, but destructive commands still ask unless full access is on.

## UI pipeline (Activity timeline)
Tool events feed a progress buffer (`src/progress-steps.mjs`) rendered by `components/Activity.jsx`: a live elapsed header while working, step rows in order, folded step summary groups after completion, a `"Show work"` / `"Hide work"` toggle, and subtle `tierLabel` / `responseModel` metadata. There is no live cat block. The saved message keeps the answer and a compact `progress` log (which also rebuilds tool receipts in `history.cjs` if a turn stopped early).

## Evaluation & plugins
- `eval/run.mjs` runs 20 fixture tasks under `eval/tasks/` in `--mock` mode or against real models (`--mode local|cloud|hybrid --config <path>`), writing JSON summaries (including prompt/completion token totals from model replies) to `eval/results/`.
- Curated plugin/ECC guidance lives in `docs/ECC.md` (no vendoring).

## Safety
Checkpoints and safe states (`checkpoint.cjs`, `checkpoints.cjs`, `safestate.cjs`) with one-click rollback and auto-rollback after two failed boots. Self-edit works on a copy of the UI and applies only on click. A network guard blocks non-local requests except the declared fetch, search and web-consult paths.
