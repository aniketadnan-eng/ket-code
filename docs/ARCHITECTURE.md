# Ket Code architecture (as of 5.15.0)

One local Windows desktop app with four modes: **Ket Code** (the only agent), **Ket Study**, **Ket Talk**, **Ket Routine** (normal screens).
It is not a cloud service and not a model: it talks to models you pick (cloud or local), gives them tools, and runs those tools on your PC.

## Built from
- Shell: Electron 33, main process in CommonJS (`electron/main.cjs`). No auto-update, no telemetry.
- UI: React 18 in `src/`, bundled by esbuild (`scripts/build-renderer.cjs`) into `dist/app.js`. CSS imported by components is emitted as `dist/components.css`.
- Data: local, in `%LOCALAPPDATA%\KetCode`. API keys live in the OS credential store.
- Engine: `electron/engine/`.

## One turn
1. `runTurn` (`engine/index.cjs`). The router (`router.cjs`) picks chat / clarify / task. Chat and clarify answer without tools.
2. Setup: skills, plugin commands and hooks, profile, memory, and one model per role (chat, planner, coder, local, verifier).
3. Planner on Plan mode or big tasks. If a cloud planner and a local coder both exist the work is split, and the cloud takes over where the local model stalls.
4. Tool loop (`core-loop.cjs`): model call, tool calls, results back, repeat until an answer or the step limit (Settings default 50; engine fallback 10; cap 100). One wrap-up warning two steps before the limit, then a tool-free final call.
5. Tool gateway (`tool-gateway.cjs`) is the only place tools run. Order: parse and coerce args, schema check, path confinement, pre-tool hook, permission policy (`policy.cjs`), checkpoint before mutations, execute, spill oversized output to `.ketcode/cache`, post-tool hook.
6. Guards: `breakers.cjs` and `verify-state.cjs` (no "file created" or "tests pass" without a matching tool result; repeat-call, failure-streak, identical-result and A-B-A-B cycle steers). `critic.cjs` and `frontier.cjs` check the diff and run rescue passes on real stall signals.
7. Output events stream to the UI. Errors show the provider's real text and a Retry button.

Every model call goes through `adapters.cjs` (OpenAI, Anthropic, Gemini formats, native tool calling, streaming, retries, fallback pool).

## Tools
Core (`engine/tools.cjs`): `read_file`, `edit_file`, `write_file`, `list_dir`, `glob`, `grep`, `run_command`, `study_repo`, `task_plan`, `memory_profile`, `memory_write`, `memory_read`, `search_chats`, `load_skill`, `web_consult`, `web_search`, `news_fetch`, `plan_task`, `spawn_subagents`, `summarize_context`. Extra handlers in `index.cjs`: `computer_use`, `clean_laptop`, `pc_maintenance`. Plugin MCP servers add more.

- `edit_file` tries an exact match, then a line-ending-normalised match, then a trailing-whitespace-tolerant match. Models that send `edits` with line hashes go through `hashline.cjs`. It reports `added` / `removed` line counts.
- `run_command` (`engine/shell.cjs`) kills the whole process tree on timeout (`timeout_ms`, default 120 s, max 600 s) and on Stop, caps buffered output, and reports `timedOut` / `aborted`.
- A file that changed on disk after the model read it is not overwritten: the edit fails with `stale: true` and the model re-reads.
- `grep` takes `include`; `glob` and `grep` skip `.git`, `node_modules`, `dist`, `build`, `.ketcode`, `coverage`.

## Permissions
Plan = read-only. Ask = approval card per change. Auto = run, but destructive commands still ask unless full access is on.

## UI pipeline (redesign)
Tool events feed a progress buffer (`src/progress-steps.mjs`) that drives the live block (`components/LiveBlock.jsx`: real file or command per step, one Ket cat that hops to the step in progress, a "Working Ns" row). When the turn ends the cat celebrates, the block collapses and is removed. The saved message keeps the answer, a small progress log and one summary line ("Done · edited 3 files"), never raw tool output. Approval cards stay visible.

## Safety
Checkpoints and safe states (`checkpoint.cjs`, `checkpoints.cjs`, `safestate.cjs`) with one-click rollback and auto-rollback after two failed boots. Self-edit works on a copy of the UI and applies only on click. A network guard blocks non-local requests except the declared fetch, search and web-consult paths.
