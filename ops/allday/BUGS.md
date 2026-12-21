# Bugs found

| ID | Found | How to reproduce | Root cause | Fix commit | Regression test | Status |
|---|---|---|---|---|---|---|
| BUG-001 | 02:30 | `critic.reviewEdits` / `frontier.readGitDiff` in a folder that is not a git repo | `execSync("git diff")` with default stdio; failure text could reach the console and errors were swallowed silently | cycle 1 commit | `test/engine/critic-git.test.mjs` ("returns no diff and prints no git noise") | fixed |
