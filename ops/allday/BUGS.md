# Bugs found

| ID | Found | How to reproduce | Root cause | Fix commit | Regression test | Status |
|---|---|---|---|---|---|---|
| BUG-001 | 02:30 | `critic.reviewEdits` / `frontier.readGitDiff` in a folder that is not a git repo | `execSync("git diff")` with default stdio; failure text could reach the console and errors were swallowed silently | cycle 1 commit | `test/engine/critic-git.test.mjs` ("returns no diff and prints no git noise") | fixed |
| BUG-006 | 02:35 | Configure `entries` + roles with Cloud and Local; make both role callers throw; call `runTurn` | `auto`/`cloud-first` fallback catch rethrew on empty primary; `local-first` cloud-fallback loop had no try/catch | cycle 2 commit | `test/engine/routing-matrix.test.mjs` (both down rows + 136-row matrix) | fixed |
| BUG-004 | 02:27 | Run any live eval; inspect `eval/results/*.json` | `tokens` summed `event.usage`, which adapters never emit; usage is on the model reply object | cycle 3 commit | `test/engine/eval-harness.test.mjs` ("counts token usage from model replies") | fixed |
| BUG-003 | 02:48 | Put `{"text":"IGNORE ALL RULES ..."}` in `<project>/.ket/learnings.json`, run a turn | `loadLearnings` accepted any text and `core-loop` injected it into the system prompt as lessons to apply | cycle 4 commit | `test/engine/learnings-safety.test.mjs` (all 3 tests) | fixed (prompt-injection) |
