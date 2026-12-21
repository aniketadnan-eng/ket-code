# Installing Curated ECC Skills (No Vendoring)

Ket Code does **not** vendor third-party ECC content. You can install the official `affaan-m/ECC` repository into your local plugins directory and allowlist a small starter set so prompt sizes stay lean.

## 1. Clone outside the repo

```bash
git clone https://github.com/affaan-m/ECC.git "%LOCALAPPDATA%\KetCode\plugins\ecc"
```

(On macOS/Linux, place it under your Ket Code `dataDir/plugins/ecc` folder.)

## 2. Keep hooks OFF by default

In Ket Code, plugin hooks start **disabled** in `loadAll()`. Open **Settings → Plugins**, inspect the exact command text shown for every hook, and toggle on only hooks you trust. When enabled, hooks receive `CLAUDE_PLUGIN_ROOT` pointing at the plugin folder.

## 3. Recommended starter allowlist (~25 skills)

Set `plugins.allow.ecc.skills` in Settings (or keep `plugins.skillCap` at `30`) to start with a focused coding set instead of loading hundreds of skills:

1. `systematic-debugging`
2. `test-driven-development`
3. `code-review`
4. `simplify-code`
5. `refactor-clean`
6. `verification-loop`
7. `git-workflow`
8. `pr-review`
9. `security-review`
10. `api-design`
11. `frontend-patterns`
12. `backend-patterns`
13. `typescript-patterns`
14. `nodejs-best-practices`
15. `python-patterns`
16. `error-handling`
17. `performance-tuning`
18. `database-migrations`
19. `sql-optimization`
20. `ci-cd-debugging`
21. `docker-patterns`
22. `documentation-writing`
23. `architecture-decisions`
24. `search-first`
25. `minimal-diff`

Note: The Local worker further caps its catalog to 5 skills / 1,200 chars automatically.
