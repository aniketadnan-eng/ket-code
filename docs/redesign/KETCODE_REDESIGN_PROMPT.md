# Ket Code UI redesign: prompt for your coding agent

Paste everything below the line into Claude Code / Z Code / Quill with the Ket Code repo open.
First copy this whole folder into the repo (for example `docs/redesign/`) so the agent can read the guide, the previews and the mockup code.

---

You are redesigning the UI of **Ket Code**, an Electron desktop coding agent. The current UI looks amateur and toy-like. The goal is the calm, minimal quality of Claude's desktop app and Z Code, with **one blue accent**, the **Ket cat kept as the brand**, and a chat that **shows only the answer once the work is done**.

## Read first
1. `docs/redesign/KETCODE_REDESIGN_GUIDE.md` is the full spec and the source of truth.
2. Look at every image in `docs/redesign/`: `preview-chat-working.png`, `preview-chat-done.png`, `preview-empty.png`, `preview-settings.png`, `preview-components.png`, and `preview-task-animation.gif` (one full task), `preview-hi-animation.gif` and `preview-cat-poses.gif`. Cat assets are in `assets/`, `mockups/cat.js` and `mockups/cat.css`. Match them closely.
3. `docs/redesign/mockups/` has working HTML/CSS/JS for the previews. Reuse the CSS tokens, the cat indicator CSS and the animation timings directly. Open `mockups/scene.html` to watch the task animation live.

## Goal
Replace the renderer UI (sidebar, chat, message and tool-call rendering, composer, empty state, settings) with the new design system. **Do not change engine, model-routing, fallback, tool-execution or IPC logic.** This is a presentation-layer rewrite plus a change in *what gets shown in the transcript*. Keep every essential feature, rewired to the new components.

## Non-negotiable requirements

1. **Tokens:** implement the CSS variables from the guide in one `tokens.css`. No hard-coded colors elsewhere. No orange, no gradients, no glows (except the soft pulse on the sidebar running dot).

2. **Sidebar, top to bottom:**
   - Brand: the **existing Ket cat** head in a rounded tile, and "Ket Code". Use `mockups/cat.js` `catHead()` (traced from the user's new cat art, `assets/ket-cat.svg`).
   - **New chat** (Ctrl N) is the only nav item at the top.
   - Recents with relative times. A running chat shows a small pulsing blue dot.
   - **At the bottom: Ket Code, Ket Study, Ket Talk, Ket Routine** as a workspace switcher (active = blue text on soft blue).
   - Footer: Settings, and "Local · private" with a green dot.
   - **Remove** Search (and Ctrl K), the Plugins item and any duplicate Routines item. **Move Plugins into Settings > Agent > Plugins.**

3. **Chat shows only the answer when the task is done:**
   - While a task runs, show a **live block**: one line per step with the **animated Ket cat sitting beside the step in progress** (it hops down to the next row as steps change) and a quiet shimmering "Working Ns" row at the bottom. Each line shows the **real file or command**: `Read engine/shell.js`, `Edited engine/shell.js +9 −3`, `Ran npm test`, plus a live last-line-of-output row for shell steps. Never generic labels. Finished steps get a tick. Rows start at the left of the content column, like the current Ket Code chat (no indent box or border).
   - **Tool calls, thinking and mid-task narration ("Let me read the main files…") must go to a progress buffer that feeds the live block, never into the transcript.**
   - When the task finishes, the live block **collapses and is removed**; the answer fades in word by word. The saved chat is only the user message and the answer.
   - If the run has no answer text, show one line like "Done · edited 3 files". If it fails, show **one** inline error row with Retry, not raw logs or "Finished with errors".
   - Store the progress log separately and keep it hidden (optional "Show work" in the message hover menu, off by default).
   - Remove the checklist card, the "Free Cloud / coder" badge and the "answered by…" footer.

4. **Working indicator:** no spinners or circles. Use the animated Ket cat (`mockups/cat.js` + `cat.css`), whose pose follows the current tool (the joints are one smooth blob via the SVG goo filter, no outlines): think, read, type, run, happy when done, wave on the empty state (guide section 7.4). **Delete every old oval spinner.**
   - **Empty state:** the waving cat and "Hi! What should Ket Code work on?".

5. **Composer:** only `+`, the permission pill (Plan / Ask / Auto), the model dropdown, mic, and send/stop. **Remove** Daily coach, the Auto/Web/Self control, the second "Auto" control, "+ Model", "Edit", "Loop" and the "Ready" label. Move still-needed actions into a `/` command menu.

6. **Empty state:** the Ket cat (blinking, slow tail sway), the line "What should Ket Code work on?", and the centered composer. No "Good morning", no suggestion cards.

7. **Settings:** a centered modal (1000×640) with a searchable left rail (Preferences / Agent / System) and flat rows (title and description left, control right). Delete the legacy-roles section and the stacked cards, and merge duplicate model settings.

8. **Type and spacing:** Inter, 14px base, 8px grid, radii 8 / 12 / 20, 1px borders at 7.5% white.

9. **Motion:** CSS-only and subtle; timings are in the guide. Respect `prefers-reduced-motion`.

## How to work
1. Explore the repo and write a short inventory: which files render the sidebar, chat, messages, tool calls, composer and settings; where tool, thinking and narration events are appended to the chat; and which old controls exist. **Show me before editing.**
2. Build in this order: tokens, then primitives (icons, cat component, shimmer), then the progress pipeline and live block, then composer, sidebar, settings, empty state, then delete dead code and CSS.
3. After each stage, launch the app (or render the page headless) and compare it to the previews. Fix visible differences before moving on.
4. Delete the components and styles you replace. No dead code, no feature flags.
5. Run the existing tests; engine and routing behavior must be unchanged.
6. Finish with real screenshots of: working state, done state, empty state, settings. Put them next to my previews and list anything you could not match and why.

## Do not
- Add dependencies unless unavoidable.
- Change model routing, the fallback order, tool-round logic or stored chat formats beyond storing the progress log separately.
- Invent features, colors or extra buttons.
- Show tool calls, narration or raw errors permanently in the chat.
