# KetCode V5.14.4 — What Was Fixed and Added

**The headline feature: Ket can now send ITSELF to a free web AI for a review and
small tweaks — and apply the tweaks on itself.** "Review yourself with the web AI"
now does the whole round trip:

1. **Package** — Ket packages its own source into a real zip
   (`data/selfreview/outbound/ketcode-self-<id>.zip`, with a KET-SELF-REVIEW.txt
   manifest inside; node_modules / dist / .git are never included).
2. **Send** — the sources ride inline in ONE crafted, polite prompt (a web chat
   can't take a binary paste, so complete files ≤ 12 KB are pasted — a truncated
   file can never be tweaked back faithfully — secrets scrubbed, electron/ first,
   a `focus` you name is pasted first even when big). A zip of everything stays on
   disk as the record of what was sent.
3. **Wait PATIENTLY** — the slow-reply problem is solved: a **10-minute answer
   poll**, the login/CAPTCHA waits in full, `maxChars` 150,000 / `maxAnswerChars`
   100,000 (the web pool now passes caller budgets through), a chat note up front
   ("replies can take minutes; Ket waits patiently"), and a slow reply is NEVER an
   error. Only a true timeout reports — kindly, and with "nothing was changed".
4. **Verify** — the reply's fenced blocks (first line = path comment, the same
   machine contract as webgen) are the tweaks. Guards: only files actually pasted
   (an unknown path is rejected, never adopted), a tweak is SMALL (at most 12
   files, 400 lines per file, 800 lines total, and no more than ~60% of a file
   changed — a rewrite is refused with "that is a rewrite, not a tweak"), and an
   empty file is refused. Then the REAL gates: `node --check` on every file, **the
   app's own vitest suite inside a fresh working copy** (the app's node_modules is
   junctioned in, so all 210 tests really run against the tweaked code), and the
   renderer build when `src/` changed. A clean "looks good, nothing to tweak"
   reply is a SUCCESS, not an error — and is never re-asked.
5. **The zip back** — the returned files are written to
   `data/selfreview/inbound/<id>.zip`: the zip Ket "gets back".
6. **Apply on itself** — `self_review_apply` (or Settings → Data → Self review →
   Apply) writes a **rollback zip of the current files FIRST**, then copies the
   tweaks over the app; `src/` changes swap the renderer through the
   self-improvement flow (last-good + auto-rollback), and `electron/`/`scripts/`
   changes are honestly marked "restart Ket to load". `rollback()` restores the
   exact previous files from the zip.

New tools for the model: `self_review` (the round trip) and `self_review_apply`
(gated apply). New IPC + Settings → Data card with the same two buttons. Every
step is also in `ket-events.log`, and a safe-state snapshot is taken before every
apply.

## Also in this pack

- The web pool's per-job budgets (`maxChars`, `maxAnswerChars`) are now
  caller-overridable — defaults unchanged (30 K / 60 K).
- The vitest-run summary now reports the test count ("210 tests passed"), not the
  file count.

## Bugs found while testing this feature (fixed)

- **A tweak guard loophole (found by the new tests)**: the small-tweak guard
  compared against files named by the REPLY, so an unknown path (`electron/evil.cjs`)
  was silently adopted as "known". The guard now compares only against the files
  Ket actually pasted.
- **Truncated files could not be tweaked back faithfully**: a file bigger than the
  paste cap was inlined truncated — the AI could then never return it complete.
  Now a file is pasted only when it fits WHOLE; everything else is honestly listed
  as "not pasted".
- **The suite gate couldn't run in the working copy** (test imports couldn't
  resolve, 8 of 9 files failed): the app's node_modules is now junctioned into
  the copy, so the app's own suite is a real gate.

## Verification (all run on this machine, 3 consecutive times each)

```
node scripts/build-renderer.cjs           # OK
npx vitest run                            # 210 passed | 1 skipped ×3 runs
npx electron . --selftest                 # SELFTEST OK ×3 (new: the selfreview
                                          #   zip round-trip + tweak guard +
                                          #   prompt contract checks)
npx electron . --smoke                    # SMOKE OK ×3 (new: asserts the
                                          #   Settings → Data → Self review card)
node ../scripts/e2e-selfreview.cjs        # the FULL round trip against the real
                                          #   app: real vitest gate in the copy,
                                          #   apply on a copy, rollback restores,
                                          #   the real app untouched
```

## Files changed in this pack

```
electron/selfreview.cjs    — NEW: the whole self-review loop (zip writer/reader,
                             packaging, prompt, patient send, tweak guard, gates,
                             inbound zip, apply + rollback)
test/selfreview.test.mjs   — NEW: 23 tests (zip round trip, packaging, prompt
                             contract, the tweak guard, the patient slow reply,
                             apply + rollback, suite-gate honesty)
scripts/e2e-selfreview.cjs — NEW: the end-to-end dry run against the real app
electron/tools.cjs         — the self_review + self_review_apply tools
electron/main.cjs          — the SelfReview store, agentContext, IPC handlers,
                             the selftest block, the pre-apply snapshot
electron/preload.cjs       — the selfreview.* bridge
electron/agent.cjs         — self_review / self_review_apply in WEB_TOOLS
electron/webpool.cjs       — per-job maxChars/maxAnswerChars passthrough
src/settings.jsx           — the Settings → Data → Self review card
src/app.jsx                — the smoke assertion for the Self review card
package.json               — 5.14.4
README.md / DEBUG-INFO.md / FIX-NOTES.txt / MANIFEST.txt — updated
```
