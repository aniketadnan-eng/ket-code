# NIGHT-LOG

## Plan
Worktree: ../tree-night, branch night/hermes from fix/engine-v2-dogfood.
Items 1-11 per instructions. Gate: npx vitest run, npm run build:renderer, smoke (launch + message + reply + no console errors + exit).

## Baseline
- vitest: 106 files, 1057 tests passed.
- build:renderer: ok.
- smoke (built-in): 3 stale dashboard label failures (pre-existing).

## Done
- Worktree created, npm ci ok.

## Failed
- (none yet)

## Skipped
- (none yet)

## Next
- Build smoke test (seed local model, send one message, check reply, no console errors).
