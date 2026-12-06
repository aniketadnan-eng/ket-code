// PATCH 20 - tiny syntax highlighter, no dependency. The language is usually unknown, so one keyword list covers the common ones.
const KEYWORDS = new Set(("def class return if elif else for while in not and or is import from as with try except finally raise pass break continue lambda yield async await None True False function const let var new this typeof instanceof switch case default throw null undefined true false export public private static void struct enum interface package fn mut impl use match self del global").split(" "));
const TOKEN_RE = /(\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*)|("(?:\\.|[^"\\\n])*"|\x27(?:\\.|[^\x27\\\n])*\x27|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)/g;
function esc(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function unesc(s) { return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "\x27").replace(/&amp;/g, "&"); }
export function highlightCode(code) {
  const s = String(code == null ? "" : code);
  if (s.length > 20000) return esc(s);
  let out = "";
  let last = 0;
  let m;
  TOKEN_RE.lastIndex = 0;
  while ((m = TOKEN_RE.exec(s)) !== null) {
    out += esc(s.slice(last, m.index));
    const t = m[0];
    let cls = "";
    if (m[1]) cls = "tk-c";
    else if (m[2]) cls = "tk-s";
    else if (m[3]) cls = "tk-n";
    else if (KEYWORDS.has(t)) cls = "tk-k";
    else if (/^[ \t]*\(/.test(s.slice(m.index + t.length, m.index + t.length + 8))) cls = "tk-f";
    out += cls ? "<span class=\"" + cls + "\">" + esc(t) + "</span>" : esc(t);
    last = m.index + t.length;
  }
  return out + esc(s.slice(last));
}
/** Highlights the contents of every <pre><code> block in already-sanitized HTML. */
export function highlightBlocks(html) {
  return String(html == null ? "" : html).replace(/<pre><code([^>]*)>([\s\S]*?)<\/code><\/pre>/g, (all, attrs, body) => "<pre><code" + attrs + ">" + highlightCode(unesc(body)) + "</code></pre>");
}
