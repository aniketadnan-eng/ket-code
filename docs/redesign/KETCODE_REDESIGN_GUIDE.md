# Ket Code redesign guide (v3)

A minimal, quiet interface in the style of Claude's desktop app and Z Code, with one blue accent, the Ket cat kept as the brand, and a chat that shows only the answer once the work is done.

Targets: `preview-chat-working.png`, `preview-chat-done.png`, `preview-empty.png`, `preview-settings.png`, `preview-components.png`, and `preview-task-animation.gif` (one full task, start to finish), `preview-hi-animation.gif` and `preview-cat-poses.gif`.
Working reference code: `mockups/`. Open `mockups/scene.html` in a browser to watch the animation loop live.

## 1. Principles

1. **Show the work live, keep only the answer.** While the agent works you see a short stream of steps. When the task is done they all disappear and only the answer remains, like Google's AI answers.
2. **No mess in the transcript.** Tool calls, "Let me look at…" narration, intermediate errors and raw logs never become permanent chat content.
3. **Quiet.** Neutral greys, one blue accent. Blue means active or primary; red means error; green means local/ok.
4. **Few controls.** Each screen shows only what is needed right now. Everything else lives in a menu, the `/` command menu or Settings.
5. **Ket is the brand.** The cat stays: sidebar logo, empty state, and as the "working" indicator.
6. **One way to do each thing.** No duplicate toggles (the old UI had "Auto" twice).

## 2. Design tokens (`tokens.css`)

```css
:root{
  --bg:#12161d; --side:#0d1117; --elev:#171d27; --elev2:#1e2632;
  --border:rgba(255,255,255,.075); --border-strong:rgba(255,255,255,.14);
  --text:#e8edf4; --muted:#9aa5b4; --faint:#66717f;
  --accent:#5b9bff; --accent-hover:#7aaeff; --accent-ink:#0b1220; --accent-soft:rgba(91,155,255,.13);
  --danger:#ff7a70; --ok:#5fd39a;
  --r-sm:8px; --r-md:12px; --r-lg:20px;
  --font:"Inter",system-ui,"Segoe UI",sans-serif;
  --mono:"JetBrains Mono",ui-monospace,Consolas,monospace;
}
```

- Body 14px / 1.55 Inter. Titles 20px semibold. Small labels 11.5px `--faint`.
- 8px spacing grid. Borders always 1px `--border` (`--border-strong` only on modals and menus).
- Icons: 16px, 1.6 stroke, `currentColor`, Lucide-style. No emoji.
- Shadows only on the composer and floating menus or modals. No glow except the soft pulse on the sidebar running dot.

## 3. Layout

| Region | Spec |
|---|---|
| Window | Sidebar 264px, main fills the rest |
| Top bar | 52px, title left, project chip and two icon buttons right |
| Conversation column | Centered, max 760px, 36px top padding, 20px gap |
| Composer | Centered, 760px, radius 20, `--elev`, 22px from the bottom |
| Settings modal | 1000×640, radius 16, rail 232px plus content pane |

## 4. Sidebar (top to bottom)

1. **Brand:** the Ket cat head in a 26px rounded tile (`--accent-soft` background, cat in `--accent`) and "Ket Code".
2. **New chat** (`Ctrl N`). This is the only nav item at the top.
3. **Recents:** chat titles, ellipsized, with relative time (`now`, `16h`, `3d`). A running chat shows a small pulsing blue dot (8px, `.pulse`) before the title, only while running.
4. **Workspace switcher, pinned to the bottom:** **Ket Code**, **Ket Study**, **Ket Talk**, **Ket Routine**. Active one is `--accent` text on `--accent-soft`. Icons: code, pencil, chat bubble, clock.
5. **Footer:** gear and "Settings" on the left; a green dot and "Local · private" on the right.

**Removed from the sidebar:** Search (and the Ctrl K shortcut), Plugins, the top "Routines" item (Ket Routine already covers it), the "Workspace" label.
**Plugins now live in Settings > Agent > Plugins.**
Ket Study, Ket Talk and Ket Routine use the same tokens, composer and list patterns as this guide. They are not mocked here.

## 5. Empty state (new chat)

The **waving Ket cat** (pose `wave`, about 300px) centered, the line **"Hi! What should Ket Code work on?"** under it, and the composer below. No suggestion cards. The wave is a 0.9s loop: arm lifts outside the head, yellow tick marks flick, the body hops slightly and a shadow shrinks as it lifts (see `preview-hi-animation.gif`). Stills: `preview-empty.png`.

## 6. Composer

Left to right: `+` attach, **permission pill** (blue, shield, chevron; menu Plan / Ask / Auto), spacer, **model dropdown** ("qwen · local"), mic, round send button.
- Placeholder: "Ask Ket Code to build, fix or explain…". While running: "Keep typing to queue a follow-up".
- Send button: empty = `--elev2` grey, ready = `--accent`, running = white stop square.
- `/` opens a command menu for what used to be buttons: Plan mode, Web search, Self-improve, Loop, Compact, Clear, Edit mode.
- Focus: border `rgba(91,155,255,.45)`, no glow.
- **Removed:** Daily coach, Auto/Web/Self segmented control, Plan/Ask/Auto segmented control, "+ Model", Edit, Loop, "Ready" dot.

## 7. How a task looks (the important part)

### 7.1 Phases

| Phase | What the user sees |
|---|---|
| Sent | Their bubble on the right. Nothing else. |
| Working | A short **live block** under the bubble: up to 4 one-line steps. Finished steps are faded with a small tick; the current step has the **Ket cat** indicator, a shimmering label and a seconds counter. Composer shows the stop button. |
| Done | The live block collapses (height and opacity, 600ms) and is **removed**. The answer fades in word by word. Stop becomes send. The sidebar dot goes away. |

The finished chat contains: the user message, the answer. Nothing else.

### 7.2 Live block rules
Layout matches Ket Code's own chat: rows start at the left edge of the 736px content column (no left border, no indent box). A step list, then a quiet **Working 8s** row at the bottom. **The cat (about 68px) sits beside the step in progress** (Searched, Read, Edited, Ran) in the icon slot, and **hops down to the next row** when the next step starts (0.3s eased move with a small arc). Finished rows show a tick and 70% opacity. The first row is `Thinking` with the cat in `think` pose, which becomes `Thought 1s`. **Show the real file or command**, like modern agents do:

```
✓ Searched   "bash.exe"        in electron/, engine/
✓ Read       engine/shell.js
✓ Edited     engine/shell.js   +9 −3
● Ran        npm test
  › 31 passed                  (live output, one line, updates in place)
```
- Columns: 60px icon slot (tick, or the cat), verb (auto width, 10px gap), target in JetBrains Mono (`.tg`), detail (`.dt`, green `+n`, red `−n`, grey for scope). Rows are 46px high. The cat is one absolutely positioned element moved with `transform: translateY()`; it is not re-created per row.
- Build them from tool events. read to `Read {path}`, grep/search to `Searched "{pattern}" in {dirs}`, edit/write to `Edited {path} +added −removed`, shell to `Ran {command}` (truncate long commands with an ellipsis, full text on hover), list to `Listed {dir}`. Use the real relative path, never a generic label like "Reading project structure".
- A step appears with a 6px rise and fade (350ms); the previous one gets a tick and drops to 55% opacity.
- For shell and test steps show the **last line of stdout** under the command, updating live, truncated to one line.
- Show at most 5 lines; older lines slide up and fade out.
- The bottom row is a shimmering `Working` plus a `tabular-nums` seconds counter (`4s`, then `1m 05s`); it becomes `Done` while the cat celebrates, just before the block collapses.

### 7.3 Keep the transcript clean (data flow)
- Route **tool calls, thinking and mid-task narration** (for example "Let me read the main code files…") to a **progress buffer** that feeds the live block. Do not append them to the message list.
- Only the **final answer** is added to the transcript. Persist the user message and the answer.
- Store the progress log separately (for debugging or an optional "Show work" item in the message hover menu, **off by default**).
- If the run ends with tools but no answer text, show one short line, for example "Done · edited 3 files", instead of an empty reply.
- **Failures:** if the task fails with no answer, show **one** inline error row (red-tinted, message, **Retry** pill). It stays until dismissed or retried. Never dump raw errors such as "Finished with errors" or stack traces into the chat; put detail behind an expander on that row.
- Remove the "Free Cloud / coder" badge, the checklist card and the italic "answered by…" line. Show the model in a tooltip on hover over the answer.

### 7.4 Working indicator: the Ket cat (no spinners)

The cat is traced from your artwork (`assets/ket-cat-reference.jpg`, silhouette match IoU 0.994) and split into animatable parts: body, tail, two arms, two feet, two eyes, whiskers. Files:

| File | Use |
|---|---|
| `assets/ket-cat.svg` | Static vector cat |
| `assets/cat-parts.json` | Parts, pivots, eyes, whiskers (source of truth) |
| `tools/trace_cat.py`, `tools/check_cat.py`, `tools/build_cat_js.py` | Re-trace or regenerate if the art changes |
| `mockups/cat.js` | `catSVG(pose,{w,cls})` and `catHead(w)`: copy this into the app as a component |
| `mockups/cat.css` | All keyframes, colors and reduced-motion rules |

**Poses follow what the agent is doing** (switch with `svg.dataset.pose`):

| Pose | When | Motion |
|---|---|---|
| `think` | Model is thinking, first ~2s, no tool yet | Thought bubble with 3 dots, slow head tilt, tail sway |
| `read` | read, search, list | Holds a book, eyes scan left and right |
| `type` | edit, write | Keyboard in front, paws tap, code bits float up |
| `run` | shell, test, build | Running in place, speed lines, dust at the feet |
| `happy` | Task finished, ~1.5s, before the steps collapse | Hop with closed happy eyes and sparks |
| `wave` | Empty state | Arm wave, tick marks, small hop |

Rules:
- Cycle lengths: wave .9s, run .45s, type .6s, happy .72s, think/read 3.6s. Keep them as divisors of 3.6s so the pose sheet loops cleanly.
- Every moving part uses a pivot wrapper: `<g translate(p)><g class="a part"><g translate(-p)>…</g></g></g>`. CSS then rotates and scales about the local origin, so there are no `transform-box` surprises. Do not put `transform-origin` on the parts.
- Colors: body `--cat:#284064`; at 96px and below use `.sm` which switches the body to `--cat-sm:#3b5f98` so it stays visible on `#12161d`. Sparks use `--spark:#eecb7e`, sampled from your GIF. **That yellow is allowed on the mascot only**, nowhere else in the UI.
- **One smooth blob.** Tail, feet, body and arms are drawn inside one group with a "goo" filter (`feGaussianBlur` 8, alpha threshold `70x-34`, then `feFlood currentColor` composited in). The joints where arms, legs and tail meet the body melt into a single shape, even while they move. `.kc{color:var(--cat)}` sets the flat fill. Do not add outlines or strokes to the parts. Only whiskers, eyes, props and wave arcs sit outside the filter.
- Arms are rounded paddles rotated ±28° at rest; they are the same colour as the body so they only show where they leave the silhouette.
- Global CSS such as `svg{width:16px;height:16px}` will override the cat's size; set width and height inline, as `catSVG` does.
- `prefers-reduced-motion`: freeze on the pose's first frame.
- `preview-cat-poses.gif` shows all poses looping.

Label shimmer (the "Working" text):
```css
.shimmer{background:linear-gradient(90deg,var(--muted),var(--text) 50%,var(--muted));background-size:200% 100%;
  -webkit-background-clip:text;background-clip:text;color:transparent;animation:sh 2s linear infinite}
@keyframes sh{to{background-position:-200% 0}}
```
Sidebar running dot:
```css
.pulse{width:8px;height:8px;margin:3px;border-radius:50%;background:var(--accent);animation:pulse 1.6s ease-in-out infinite}
@keyframes pulse{0%,100%{box-shadow:0 0 0 0 rgba(91,155,255,.5);opacity:1}60%{box-shadow:0 0 0 6px rgba(91,155,255,0);opacity:.75}}
```
**Delete every old oval spinner.**

### 7.5 Answer
Plain left-aligned text, no bubble, no avatar, 760px max. Fades in word by word (about 45ms per word, 220ms per fade) as it streams: append to the same DOM node, never re-render the whole message. Inline code uses mono 12.5px on `--elev`. Code blocks: `--elev`, 1px border, radius 12, copy button on hover.

### 7.6 User message
Right-aligned, `--elev`, radius 20, padding 11/16, max 78% wide.

## 8. Settings
Centered modal opened from the sidebar "Settings" or `Ctrl ,`. Esc or the scrim closes it.
- **Rail:** pill search that filters rows live. Groups: **Preferences** (General, Appearance, Voice), **Agent** (Models, Permissions, Memory, **Plugins**), **System** (Routines, Data & privacy, About).
- **Pane:** title, one-line subtitle, then groups: bordered, radius 12, on `--bg`. Each row: title (14px) and description (12.5px `--muted`) left, control right, 14/16px padding, 1px dividers.
- **Controls:** segmented pill, toggle (34×20, blue when on), select (radius 8, `--elev`), number input, buttons.
- **Models page:** Coding model, Vision & fallback model, Tool rounds, Auto-fallback toggle, then "Saved models" with `local` (green) and `cloud` (blue) tags, reorder, Edit, Delete and a primary **New model** button. Order is the fallback order. Remove "Legacy roles (old engine)" and the stacked cards.
- Remove any setting that no longer changes behavior. If unsure, list it for me.

## 9. Motion

| Thing | Motion |
|---|---|
| Ket cat (working) | breathe 2.4s, eye scan 2.4s, blink every 4.8s |
| Step label | 2s shimmer |
| New step | fade and 6px rise, 350ms |
| Live block removal | height and opacity to 0, 600ms, then remove from DOM |
| Answer | words fade in, 45ms stagger, 220ms each |
| Menus and modal | fade and 6px rise, 140ms; scrim 140ms |
| Hover | background only, 100ms |

Wrap non-essential motion in `@media (prefers-reduced-motion: reduce){ *{animation:none!important;transition:none!important} }`. With reduced motion, the live block just swaps text and the answer appears at once.

## 10. Implementation plan

1. **Inventory (no edits).** List the files that render sidebar, chat, messages, tool calls, composer and settings, the old controls, and where tool and thinking events are appended to the chat. Mark each old control *keep / move to `/` menu / delete*. Show me before editing.
2. **Tokens.** Add `tokens.css`, import it first, replace hard-coded colors.
3. **Primitives.** Icons (`mockups/icons.js`), cat component (`cat.js` + `cat.css`), shimmer label, button, pill, tag, toggle, select, menu.
4. **Progress pipeline.** Add the progress buffer and live block. Stop appending tool calls, thinking and narration to the transcript. On completion, collapse the block and append only the answer.
5. **Composer** and `/` menu.
6. **Sidebar** (cat brand, New chat, Recents, bottom workspace switcher, footer) and top bar. Move Plugins into Settings.
7. **Settings modal.**
8. **Empty state** with the cat.
9. **Cleanup.** Delete unused components, CSS and old spinners. Search for old class names to confirm nothing references them.
10. **Verify** against section 11.

## 11. Acceptance checklist

Compare the running app to the previews at 1440×900.

- [ ] No orange; accent is `#5b9bff`; all colors come from tokens.
- [ ] Sidebar: cat brand, New chat only at the top, Recents, **Ket Code / Study / Talk / Routine at the bottom**, Settings footer. No Search, no Plugins.
- [ ] Plugins are reachable from Settings > Agent.
- [ ] Composer has exactly: `+`, permission pill, model dropdown, mic, send/stop. No Daily coach, duplicate Auto, "+ Model", Edit, Loop or "Ready".
- [ ] While a task runs: at most 4 live steps, the cat indicator on the current one, a seconds counter, and no tool calls or narration in the chat.
- [ ] When a task finishes: the live block collapses and is gone; the chat shows only the user message and the answer.
- [ ] A failed task shows one inline error row with Retry, not raw logs.
- [ ] All old oval spinners are gone.
- [ ] Settings is a centered modal with a searchable rail and flat rows; no legacy section.
- [ ] `prefers-reduced-motion` stops animations.
- [ ] Engine, routing and fallback behavior unchanged (run the existing tests).

## 12. Files in this package

| File | Purpose |
|---|---|
| `KETCODE_REDESIGN_PROMPT.md` | Paste into your coding agent |
| `KETCODE_REDESIGN_GUIDE.md` | This spec |
| `preview-chat-working.png` | Chat while the agent works: running cat, real files and commands |
| `preview-chat-done.png` | Same chat after the task: only the answer remains |
| `preview-task-animation.gif` | One whole task: steps appear, cat changes pose, steps collapse, answer streams in |
| `preview-hi-animation.gif` | Empty-state waving cat |
| `preview-cat-poses.gif` | All cat poses looping |
| `preview-empty.png` | New chat with the waving cat |
| `preview-settings.png` | Settings modal |
| `preview-components.png` | Colors, cat poses, steps, composer, pickers, buttons |
| `assets/` | Cat vector, parts JSON and your reference art |
| `tools/` | Python scripts that traced the cat and generate `cat.js` |
| `mockups/` | Working HTML/CSS/JS behind the previews (`scene.html` plays live, `cats.html` is the pose sheet) |
