---
name: ket-code-patching
description: "Surgical edits to Ket's own code: read exact lines, small edit_file patches, targeted tests."
version: 1.0.0
author: Ket
license: MIT
platforms: [windows, linux, macos]
metadata:
  hermes:
    tags: [patch, edit, ket, surgical, refactor, bugfix, edit_file]
---

# Ket Code Patching

Use this skill when you change code in Ket itself or in a project that Ket works on.

## Rules

1. **Read before you edit.** Read the exact lines with `read_file` so `edit_file` gets the real text. Never guess whitespace or quotes.
2. **Keep patches small.** One logical change per edit. Use `edit_file` with a unique `old_string`; add enough context lines to make it unique.
3. **Batch independent reads.** Read all files the change needs in one step, then make all known edits in one step.
4. **Do not rewrite whole files.** Use `write_file` only for new files. For existing files use `edit_file`.
5. **Match the project style.** Copy nearby naming, quoting, comment style and helper patterns. Do not add libraries the project does not use.
6. **Change only what the task asks.** Do not refactor, rename or reformat unrelated code.
7. **Check with the smallest test.** Run the focused test file with `run_command` (`npx vitest run <file>`). Run the renderer build or smoke check only when the change needs it.
8. **If an edit fails,** re-read the file, then retry with the exact current text. Do not loop on the same failed string.
9. **Report what you saw.** Say what changed, what check ran, and what failed or was not checked.

## Quick check

After the patch, confirm:
- The old text is gone and the new text is present.
- Imports and exports match their callers.
- The focused test passes.
- No unrelated files changed.
