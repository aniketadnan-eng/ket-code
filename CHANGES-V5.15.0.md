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
- Live block wired into the chat: tool calls and narration no longer enter the transcript; the saved chat keeps the answer, a compact progress log and a "Done · …" line.
- Tests: `test/engine/harness-tools.test.mjs`, `test/ui-progress-pipeline.test.mjs`.

## Removed
- `LiveThink` orb spinner, the old `ToolTimeline` ("Finished with errors" row), the duplicate `mockups/cat.js`, the task-card spinning ring (now a pulse).
