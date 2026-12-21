# Ideas not done yet

| Date | Idea | Why not now |
|---|---|---|
| 2026-12-21 | Send PolyStrata's `strata_prefix` / `pin` for the stable system-prompt prefix on local PolyStrata endpoints so multi-turn turns hit its KV cache. | Needs a live A/B on the eval (tokens/time) and server-specific detection; `cache_prompt` is ignored by PolyStrata. Measured today: exact-repeat prompt 892 ms -> 27 ms, different tail 0 cached. |
| 2026-12-21 | Add an optional sandbox for explicitly enabled plugin hooks (today an enabled hook is a trusted shell command and can write anywhere). | Hooks are default OFF and require exact-command review; a real sandbox needs OS-level isolation or a policy design. |
| 2026-12-21 | Add 10 harder eval tasks (multi-file, misleading errors, follow-up question) and a same-session lesson-growth experiment with live models. | Time budget of this session; only the lesson capture/recall mechanism was tested (`test/engine/learnings-loop.test.mjs`). |
| 2026-12-21 | Run `npm run selftest` / `npm run smoke` and a live Electron window check. | `createMainWindow` shows a window on load; the standing user rule says not to open Ket Code windows unless asked. |
| 2026-12-21 | Persistence fault injection (kill mid-save, corrupt session JSON, concurrent saves from two windows). | Existing `crash-safe-history-and-safemode` tests cover part; a full injection sweep was not reached. |
