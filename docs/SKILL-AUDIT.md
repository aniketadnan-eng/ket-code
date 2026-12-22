# Skill audit (2026-12-22)

## Bugs found and fixed

1. **Symlinked skill folders were skipped.** `~/.claude/skills/*` are symlinks to `~/.agents/skills/*`. The scanner checked `dirent.isDirectory()`, which is false for a symlink. 9 Claude skills were invisible. Fixed in `electron/engine/skills.cjs`: symlinks are followed with `fs.statSync`. Loaded now: 25 personal + 9 Claude = 34.
2. **Local models saw only the first 5 skills.** `electron/engine/strategy.cjs` capped the local catalog at 5 skills / 1200 chars. With 25+ skills most were invisible. Raised to the same catalog as cloud: 40 skills / 8000 chars (also in `index.cjs`, `prompt.cjs`, `core-loop.cjs`).
3. **Catalog cut at 30 skills / 6000 chars.** 34 skills did not fit. Raised to 40 skills / 8000 chars in `skills.cjs`. All 34 skills are now listed (4734 chars).
4. **A plain skill name did not trigger the skill.** The router needed 2 shared words. Now a full skill name in the message is a strong match (`caveman`, `use caveman-commit`). The catalog header also tells the model to self-load a matching skill without the user naming it (Claude Code behaviour).

## Skill status (34 loaded)

| Skill | Source | Works | Notes |
|---|---|---|---|
| blocked-page-recovery | bundled | yes | web fetch fallback rules |
| cavecrew | personal | yes | subagent presets; needs Ket `spawn_subagents` (tool map is added) |
| caveman | personal | yes | tone mode; most rules already in base prompt conciseness block |
| caveman-commit | personal | yes | Conventional Commits; commit format not in base prompt |
| caveman-compress | personal | loads | points to `scripts/compress.py` that is not installed with the folder |
| caveman-discover | personal | loads | Caveman Cloud workflow labels; not useful for Ket |
| claude-code | bundled | yes | `claude` CLI found; long body (35 KB) |
| codebase-inspection | bundled | weak | needs `pygount` (not installed) |
| codex | bundled | weak | needs `codex` CLI (not installed) |
| computer-use | bundled | weak | needs `cua-driver` (not installed) |
| document-to-action-items | bundled | yes | document workflow |
| dogfood | bundled | yes | exploratory web QA |
| github | bundled | weak | needs `gh` CLI (not installed) |
| hermes-agent | bundled | yes | `hermes` CLI found; not useful for Ket sessions |
| ket-code-patching | personal | yes | already duplicated in base prompt |
| meeting-action-items | bundled | yes | meeting notes workflow |
| obsidian | bundled | yes | only useful if an Obsidian vault exists |
| requesting-code-review | bundled | yes | pre-commit review |
| simplify-code | bundled | yes | 4-agent cleanup |
| spike | bundled | yes | throwaway experiment workflow |
| systematic-debugging | bundled | yes | 4-phase root cause |
| test-driven-development | bundled | yes | RED-GREEN-REFACTOR |
| verify-before-done | personal | yes | already duplicated in base prompt |
| weekly-review-planning | bundled | yes | personal planning |
| windows-powershell | personal | yes | already duplicated in base prompt |
| agent-browser | Claude symlink | weak | `agent-browser` CLI not installed |
| cross-review | Claude symlink | yes | needs a second model |
| frontend-design | Claude symlink | yes | UI design rules |
| init | Claude symlink | yes | AGENTS.md bootstrap |
| plan | Claude symlink | yes | task breakdown |
| research | Claude symlink | yes | codebase exploration |
| skill-creator | Claude symlink | yes | write/benchmark skills |
| zen-comprehensive-review | Claude symlink | weak | needs `zen` CLI (not installed) |
| zen-review | Claude symlink | weak | needs `zen` CLI (not installed) |

No skill fails to parse. Every skill auto-matches its own name, except `zen-review` also pulls in `cross-review` first (both share the word "review").

## Already in the code (no need to load)

These skills repeat the base system prompt, so loading them costs tokens without adding rules:

- `verify-before-done` -> "VERIFICATION", "Verify, and know when to stop", "Truthfulness" blocks in `electron/engine/prompts/system.md`.
- `ket-code-patching` -> "Make changes through the tools", `edit_file` vs `write_file`, smallest test rule.
- `windows-powershell` -> "OS IS WINDOWS" + tool-rule block.
- `caveman` -> "Conciseness" block (short, no filler, lead with answer).

## Good additions to bake into the base prompt next

- Commit message rules from `caveman-commit` (Conventional Commits, imperative subject, no AI trailer unless asked). Not in base prompt yet.
- A short "check skills first" rule is now in the skill catalog itself, so no skill load is needed for that.
- Tool-calling discipline is already in "# Tool rules for small models". Do not add a new skill for it.

## Newer / better skills (research, Dec 2026)

| Pack | Why it helps | Link |
|---|---|---|
| obra/superpowers | plan -> TDD -> review loop, 15 skills incl. systematic-debugging, verification-before-completion | github.com/obra/superpowers |
| mattpocock/skills | small composable skills: grill-me, handoff, tdd, diagnosing-bugs | github.com/mattpocock/skills |
| DietrichGebert/ponytail | less code, reuse before writing, no safety cuts | github.com/DietrichGebert/ponytail |
| multica-ai/andrej-karpathy-skills | 4 rules: no silent assumptions, no bloat, no drive-by edits | github.com/multica-ai/andrej-karpathy-skills |
| anthropics/skills | official skill-creator and document skills | github.com/anthropics/skills |
| addyosmani/agent-skills | lifecycle commands: spec, plan, build, test, review, ship | github.com/addyosmani/agent-skills |
| garrytan/gstack | diff review, real-browser QA, destructive-command guard | github.com/garrytan/gstack |
| cloudflare/security-audit-skill | multi-agent security audit | github.com/cloudflare/security-audit-skill |

Caveman itself (JuliusBrussee/caveman) is still current; this machine has the 5 caveman skills from it.
Install method in Ket: copy the skill folder to `~/.ketcode/skills/` (or install as a plugin folder in Settings -> Plugins). Review a third-party SKILL.md before installing; it is prompt text the model will follow.


## Update: installed, pruned and wired (2026-12-22, second pass)

### Installed (from GitHub, full skill folders with helper files)

| Skill | Source |
|---|---|
| brainstorming | obra/superpowers |
| writing-plans | obra/superpowers |
| executing-plans | obra/superpowers |
| grill-me | mattpocock/skills (user-only, `/grill-me`) |
| grilling | mattpocock/skills |
| handoff | mattpocock/skills (user-only, `/handoff`) |
| diagnosing-bugs | mattpocock/skills |
| ponytail | DietrichGebert/ponytail |
| karpathy-guidelines | multica-ai/andrej-karpathy-skills |
| security-audit | cloudflare/security-audit-skill |

### Moved out to `~/.ketcode/skills-disabled-2026-12-22/` (nothing deleted)

- Needs a tool not installed: `codex`, `github`, `codebase-inspection`, `computer-use`.
- Missing helper script or wrong product: `caveman-compress`, `caveman-discover`, `hermes-agent`.
- Duplicate of base prompt: `verify-before-done`, `windows-powershell`, `ket-code-patching`.
- Niche / not coding: `obsidian`, `weekly-review-planning`, `meeting-action-items`, `document-to-action-items`, `dogfood`.

### Removed from `electron/bundled-skills/`

The same 11 bundled copies as above (codex, github, codebase-inspection, computer-use, hermes-agent, ket-code-patching, obsidian, weekly-review-planning, meeting-action-items, document-to-action-items, dogfood). Bundled set is now 7: blocked-page-recovery, claude-code, requesting-code-review, simplify-code, spike, systematic-debugging, test-driven-development.

### Ket engine support added

- `disable-model-invocation: true` is parsed. Such skills are hidden from the catalog and from auto-match; they run only with `/name`. `load_skill` refuses them with a message.
- `load_skill` result and injected skill text now include the skill folder path, so helper scripts (`$SKILL_DIR`) can be found. The tool map line tells the model that "Skill tool" means `load_skill`.
- Skill body cap raised from 16000 to 50000 chars so brainstorming, executing-plans, security-audit and claude-code load in full.

### Still owned by another tool (left as is)

`~/.claude/skills` symlinks: agent-browser, cross-review, frontend-design, init, plan, research, skill-creator, zen-comprehensive-review, zen-review. `agent-browser` and both `zen-*` need CLIs that are not installed.
