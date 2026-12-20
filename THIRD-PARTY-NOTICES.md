# Third-party notices

KetCode contains or uses code and content from the projects below. Their licenses apply
to those parts.

## OpenCode

- Project: OpenCode — https://github.com/anomalyco/opencode (formerly sst/opencode)
- License: MIT
- Used in: `electron/engine/edit-replacers.cjs` (CommonJS port of the edit tool's fuzzy
  `old_string` replacer chain from `packages/opencode/src/tool/edit.ts`). OpenCode's file
  notes that its edit approaches come from cline and gemini-cli.
- `electron/agent.cjs` has comments that describe ideas taken from OpenCode
  (`file/time.ts` style read dedupe, `task.ts` step-budget pattern).

```
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Bundled skills (`electron/bundled-skills/`)

These Markdown skills come from outside authors. Each `SKILL.md` lists its own author and
license in its front matter. Many are from Hermes Agent / Nous Research under the MIT
license (for example `hermes-agent`, `codex`, `github`). They keep their own licenses.
