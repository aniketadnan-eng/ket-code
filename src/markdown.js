// KetCode V5 — markdown rendering: marked + DOMPurify, code blocks with a Copy button.
// Raw ** and ===== lines are never shown to the user (fix-pack A4).
import { marked } from "marked";
import DOMPurify from "dompurify";
import { highlightBlocks } from "./highlight.js";

marked.setOptions({ breaks: true, gfm: true });

/** Renders markdown to safe HTML with copy buttons on code blocks. */
export function renderMarkdown(text) {
  const raw = marked.parse(String(text ?? ""));
  const clean = DOMPurify.sanitize(raw, { FORBID_TAGS: ["style", "form", "input", "iframe"], FORBID_ATTR: ["style", "onerror", "onload"] });
  return highlightBlocks(clean);
}

/** Attaches Copy buttons to every <pre> in a container (called after DOM update). */
export function attachCopyButtons(rootEl) {
  if (!rootEl) return;
  for (const pre of rootEl.querySelectorAll("pre")) {
    if (pre.querySelector(".copy")) continue;
    const btn = document.createElement("button");
    btn.className = "copy";
    btn.textContent = "Copy";
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(pre.querySelector("code")?.innerText ?? pre.innerText.replace(/^Copy\n?/, ""));
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = "Copy"; }, 1200);
      } catch { /* clipboard denied */ }
    });
    pre.appendChild(btn);
  }
}
