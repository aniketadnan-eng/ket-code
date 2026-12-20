# Ket Code redesign: step-by-step prompts (v4)

**Why this exists.** The first prompt was one big job. Ket Code's own agent hit its step cap and implemented nothing. These are **7 small prompts**. Paste them **one at a time, in order**, into your coding agent (Claude Code, Z Code, Quill, or Ket Code itself). Start a fresh chat for each. Do not move on until the check at the end of a prompt passes.

**Put the package in the repo first:** unzip `Ket-Code-Redesign.zip` into `docs/redesign/` (so you have `docs/redesign/mockups/`, `assets/`, `KETCODE_REDESIGN_GUIDE.md` and the PNG/GIF previews).

**Facts every prompt relies on (all verified from your screenshot and session):**
- There is **no Claude / "Cloud Coder" / Opus / Haiku** in this app. Do not mention them anywhere.
- The local model is **Qwen 4**: the server at `http://127.0.0.1:8080/v1/models` reports id `swift-qwen4-35b-a3b-gsq-rco-iq3_xxs` (MoE 35B, ~3B active, IQ3_XXS, 65k context). It is not Qwen 3.5 9B.
- The "cloud" tier is whatever providers are configured (web-AI consults such as DeepSeek, ChatGPT, Z.ai). Never hard-code a model name for it.
- Real UI colors (sampled from your screenshot): main `#12161d`, sidebar `#0d1117` (darker than main), raised `#171d27`, hover `#1e2632`, accent `#5b9bff`.
- Files that exist: `src/app.jsx`, `src/entry.jsx`, `src/highlight.js`, `src/components/TierPill.jsx`, `electron/engine/{index,router,adapters,core-loop,context,effort-tiers,tiers}.cjs`, `electron/local-model.cjs`.
- **Never edit** routing, fallback order, tier selection, tool execution, IPC channel names or the chat storage format (except where a prompt says to add a separate progress log).
- Existing checks to run after each prompt: `node scripts/verify-harness-modules.cjs` and `npx vitest run`.

**Rules for the agent (repeat at the top of every prompt):**
> Work in small steps. Read only the files named in this prompt. Do not scan the whole repo. If you are about to run out of steps, stop, commit what works, and say exactly what is left. Never claim something is done unless you ran the check and it passed. Never state which model you are.

---

## Prompt 0: Stop the model lying about what it is (do this first)

> Work in small steps. Read only the files named here. Never state which model you are.
>
> **Problem.** In Ket Code the assistant says it is "Cloud Coder", "Claude Opus 4.8 with haiku fallback" and that the local model is "Qwen3.5 9B". All of that is false. The real local model is Qwen 4 (`swift-qwen4-35b-a3b-gsq-rco-iq3_xxs`, from `http://127.0.0.1:8080/v1/models`). There is no Claude in this app.
>
> **Do:**
> 1. In `electron/` and `src/` search (grep) for these strings: `Cloud Coder`, `Opus`, `haiku`, `Qwen3.5`, `Qwen 3.5`, `9B`, `Free Cloud`, `coder tier`. List every hit with file and line before changing anything.
> 2. In every **system prompt or persona text** (not in UI code), delete any sentence that names a model, version, parameter count or vendor. Replace with this one runtime-built line, generated from real data each turn:
>    `Backend this turn: {tierLabel}. Model id reported by the provider: {modelId}. If the user asks what model you are, answer with exactly these two facts and say you cannot know anything more about yourself.`
>    - For the local tier, `modelId` comes from the `id` field of `GET http://127.0.0.1:8080/v1/models` (cache it; refresh when the server restarts).
>    - For cloud tiers, `modelId` is the model string that the adapter actually sent in its request (or the response's `model` field if present).
>    - `tierLabel` is just `local` or `cloud`.
> 3. In `src/components/TierPill.jsx` and anywhere a badge shows "Free Cloud" or "coder": stop rendering that badge in the chat. Show `modelId` only as a tooltip when hovering the answer.
> 4. Do **not** touch router, fallback, override parsing or tier selection.
>
> **Check:** `node scripts/verify-harness-modules.cjs` and `npx vitest run` pass. Start a new chat and ask "what model are you?". The answer must only repeat the injected facts. Grep again: zero hits for the strings in step 1 inside prompts.

---

## Prompt 1: Tokens and the cat

> Work in small steps. Read only: `docs/redesign/KETCODE_REDESIGN_GUIDE.md` (sections 2 and 7.4), `docs/redesign/mockups/shared.css`, `cat.css`, `cat.js`, and the app's current main CSS file. Never state which model you are.
>
> **Do:**
> 1. Create `src/styles/tokens.css` with the CSS variables from section 2 of the guide. The values are: `--bg:#12161d; --side:#0d1117; --elev:#171d27; --elev2:#1e2632; --text:#e8edf4; --muted:#9aa5b4; --faint:#66717f; --accent:#5b9bff; --danger:#ff7a70; --ok:#5fd39a;` plus radii 8/12/20 and fonts Inter + JetBrains Mono. Import it first. Replace hard-coded colors in the app CSS with these variables.
> 2. Copy `docs/redesign/mockups/cat.js` and `cat.css` into `src/components/cat/`. Wrap `window.catSVG(pose,{w,cls})` as a React component `<KetCat pose="run" size={68} small />` that renders the same SVG (use `dangerouslySetInnerHTML` on the string, or port it to JSX; keep the markup identical). Poses: `idle wave run read type think happy`.
> 3. Replace the sidebar brand logo with `catHead(30)`.
> 4. Delete the old oval spinner and its CSS.
>
> **Check:** build runs. Add a throwaway route or story that shows all 7 poses next to `docs/redesign/preview-cat-poses.gif`; they must match (one smooth blob, no outlines, joints merged). Remove the throwaway after checking.

---

## Prompt 2: Progress pipeline (data flow only, no visuals yet)

> Work in small steps. Read only: `src/app.jsx` and the code that receives engine events (search for where tool calls and streamed text are appended to messages). Never state which model you are.
>
> **Goal.** While a task runs, tool calls, thinking and mid-task narration ("Let me read the files...") must NOT be added to the chat transcript. They go to a separate per-session **progress buffer**. Only the final answer is added to the transcript.
>
> **Do:**
> 1. Add per-session state `progress: { steps: [], status: '', startedAt, running }`. A step is `{ id, kind, verb, target, detail, outputLine, startedAt, endedAt }`.
> 2. Map events to steps: read -> `Read {relative path}`; grep/search -> `Searched "{pattern}" in {dirs}`; edit/write -> `Edited {path} +{added} -{removed}`; shell -> `Ran {command}` with `outputLine` = last stdout line updated live; list -> `Listed {dir}`. Use real paths and commands, never generic labels. `kind` is one of `think | read | edit | run`.
> 3. The engine's status phrase (for example "Chasing it down") and skill name go into `progress.status` as plain text. Do not render the skill as a green pill.
> 4. When the run ends: set `running=false`, add **only the final answer text** to messages. Save `progress.steps` in a separate field on the session (for an optional "Show work" item, off by default). Do not change the existing stored message format.
> 5. If the run ends with no answer text: add one line "Done · edited N files" (or "Done" if none).
> 6. If it fails with no answer: add one **error row** (message + Retry). Never dump "Finished with errors" or stack traces; put detail behind an expander.
> 7. Remove the checklist card ("Explored N files, Ran ...") and the "Free Cloud / coder" badge from the transcript.
>
> **Check:** `npx vitest run` passes. Send a task that reads files and runs a command. During the run, the transcript has only the user message; `progress.steps` fills in. After the run, the transcript has the user message and the answer, nothing else.

---

## Prompt 3: The live block (the cat beside each step)

> Work in small steps. Read only: `docs/redesign/KETCODE_REDESIGN_GUIDE.md` (section 7), `docs/redesign/mockups/scene.html`, `shared.css` (the `.live` rules), and the progress state from Prompt 2. Never state which model you are.
>
> **Build `<LiveBlock />`** from `progress`, matching `docs/redesign/preview-chat-working.png` and `preview-task-animation.gif`:
> - Rows start at the left edge of the content column (736px wide). No border, no indent box. Row height 46px: 60px icon slot, verb (grey), target (JetBrains Mono), detail (`+9` green, `-3` red).
> - **One `<KetCat>` (68px, small) sits in the icon slot of the step in progress and hops down to the next row** when a new step starts (translateY with a 0.3s ease and a small arc). Finished rows show a tick at 70% opacity.
> - Cat pose by step kind: `think` -> think, `read` -> read, `edit` -> type, `run` -> run. When the run ends: `happy` for about 1.5s.
> - First row is `Thinking` (becomes `Thought 1s` when done).
> - Under a running command show its last output line, updating in place.
> - Bottom row: shimmering `Working` (or the engine's status phrase) plus a seconds counter.
> - When the run ends: the block collapses (height and opacity to 0 in 0.65s) and is removed; the answer fades in word by word (45ms stagger, 220ms fade). Treat a `<code>` span as one word.
> - `prefers-reduced-motion`: no hop, no fade stagger; cat shows its first frame.
>
> **Check:** compare with `preview-task-animation.gif` at t=2s, 4s, 9s. After the run, the chat shows only the user bubble and the answer.

---

## Prompt 4: Composer and sidebar

> Work in small steps. Read only: `docs/redesign/KETCODE_REDESIGN_GUIDE.md` (sections 4 and 6), `docs/redesign/preview-chat-done.png`, and the composer and sidebar components. Never state which model you are.
>
> **Composer:** keep only `+`, the permission pill (Plan / Ask / Auto, one control), the model dropdown, mic, and send/stop (icon button, not the word "Stop"). **Remove:** Daily coach, the Auto/Web/Self control, the second Auto, `+ Model`, `Edit`, `Loop`, the "Thinking..." label, and the top-bar "Full access" chip. Move any still-needed action into a `/` command menu. Do not remove the Web/Self route logic from the engine; only the visible control goes (leave the `/local` and "use qwen" overrides working).
>
> **Sidebar:** cat brand (from Prompt 1), `New chat` as the only top nav item, `Recents` (running chat shows a small pulsing blue dot), at the bottom the switcher `Ket Code / Ket Study / Ket Talk / Ket Routine`, then a footer with avatar, name and a gear icon that opens Settings. **Remove** Search (and Ctrl K), top-level Plugins, and any duplicate Routines item. The old "WORKSPACE" caption and RECENTS count go too.
>
> **Check:** screenshot next to `preview-chat-done.png`: same structure, same navy palette.

---

## Prompt 5: Settings

> Work in small steps. Read only: `docs/redesign/KETCODE_REDESIGN_GUIDE.md` (section 8), `docs/redesign/mockups/settings.html`, `preview-settings.png`, and the current settings component(s). Never state which model you are.
>
> Rebuild Settings as a **centered modal** with a left rail and a search box at the top of the rail: Preferences, **Agent (includes Plugins)**, System. Flat rows (label on the left, control on the right), no cards inside cards. Models page: saved models list with a `local` / `cloud` tag and the **real model id** (for the local one use the id from `/v1/models`). Make every page actually work with the existing settings store: no dead pages. Plugins move here, under Agent.
>
> **Check:** every rail item opens a working page; changing a setting persists after restart; match `preview-settings.png`.

---

## Prompt 6: Empty state, cleanup, final check

> Work in small steps. Read only: `docs/redesign/preview-empty.png`, `preview-hi-animation.gif`, and the empty-state component. Never state which model you are.
>
> 1. Empty state: the waving cat (`<KetCat pose="wave" size={300}>`), the line **"Hi! What should Ket Code work on?"**, and the composer. No suggestion cards.
> 2. Delete dead code and CSS from the old UI (old spinner, badge, checklist card, removed controls).
> 3. Run `node scripts/verify-harness-modules.cjs` and `npx vitest run`.
> 4. Go through the acceptance checklist in section 11 of `KETCODE_REDESIGN_GUIDE.md` and report each line as pass or fail. List anything that fails; do not claim it passes.

---

### If an agent still does not finish a prompt
Split that prompt in half and run the halves separately. Prompts 2 and 3 are the biggest; each can be split by its bullet list.
