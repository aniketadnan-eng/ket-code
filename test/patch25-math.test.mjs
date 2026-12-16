// PATCH 25 tests - domToMarkdown must extract clean LaTeX from KaTeX output.
// Same loading approach as patch16.test.mjs: the REAL function + a fake DOM.
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { domToMarkdown } = require("../electron/webconsult.cjs");

const TK = String.fromCharCode(96);
const T = (s) => ({ nodeType: 3, textContent: s });
const E = (tag, kids = [], attrs = {}, parent = null) => {
  const node = { nodeType: 1, tagName: tag, childNodes: kids, getAttribute: (k) => (k in attrs ? attrs[k] : null), parentNode: parent };
  for (const c of kids) { if (c && typeof c === "object") c.parentNode = node; }
  return node;
};
const MATH_TEX = "\\begin{bmatrix} 1 & 2 & 3\\\\ 4 & 5 & 6 \\end{bmatrix}";
// katex children exactly as verified in ChatGPT's real page
const katexEl = ({ mathDisplay = null, annEnc = "application/x-tex", htmlText = "123456" } = {}) => {
  const mathKids = [E("MROW", [E("MN", [T("1")]), E("MN", [T("2")]), E("MN", [T("3")]), E("MN", [T("4")]), E("MN", [T("5")]), E("MN", [T("6")])])];
  // a real DOM element derives textContent from its children; the fake node must carry it itself
  if (annEnc) { const an = E("ANNOTATION", [T(MATH_TEX)], { encoding: annEnc }); an.textContent = MATH_TEX; mathKids.push(an); }
  const math = E("MATH", [E("SEMANTICS", mathKids)], mathDisplay ? { display: mathDisplay } : {});
  return E("SPAN", [
    E("SPAN", [math], { class: "katex-mathml" }),
    E("SPAN", [T(htmlText)], { class: "katex-html", "aria-hidden": "true" }),
  ], { class: "katex" });
};
const FENCEM = TK.repeat(3) + "math";

describe("patch25 domToMarkdown KaTeX extraction", () => {
  it("M1 display formula (katex-display wrapper): fenced math block, no soup", () => {
    const k = katexEl({ mathDisplay: "block" });
    const root = E("DIV", [E("P", [T("Example: "), E("SPAN", [k], { class: "katex-display" }), T(" done")])]);
    const out = domToMarkdown(root, () => "X");
    expect(out).toContain(FENCEM);
    expect(out).toContain(MATH_TEX);
    expect(out).not.toContain("123456");
    expect(out).not.toContain("[142536]");
    // fence lines: the "math" fence opener is on its own line and a closing fence exists
    expect(out).toContain("\n" + FENCEM + "\n");
    expect(out).toContain("\n" + TK.repeat(3));
  });

  it("M2 display detected only by <math display='block'> (no katex-display wrapper)", () => {
    const k = katexEl({ mathDisplay: "block" });
    const root = E("DIV", [E("P", [T("Example: "), k, T(" done")])]);
    const out = domToMarkdown(root, () => "X");
    expect(out).toContain(FENCEM);
    expect(out).toContain(MATH_TEX);
    expect(out).not.toContain("123456");
  });

  it("M3 inline formula: $tex$ inside the sentence, no fence", () => {
    const k = katexEl();
    const root = E("DIV", [E("P", [T("Example: "), k, T(" done")])]);
    const out = domToMarkdown(root, () => "X");
    expect(out).toContain("Example: $" + MATH_TEX + "$ done");
    expect(out).not.toContain(FENCEM);
    expect(out).not.toContain("123456");
  });

  it("M4 two formulas in one answer, in order", () => {
    const k1 = katexEl();
    const k2 = katexEl();
    const root = E("DIV", [E("P", [T("A "), k1, T(" B "), k2, T(" C")])]);
    const out = domToMarkdown(root, () => "X");
    const first = out.indexOf(MATH_TEX);
    expect(first).toBeGreaterThan(-1);
    expect(out.indexOf(MATH_TEX, first + 1)).toBeGreaterThan(first);
    expect(out).not.toContain("123456");
  });

  it("M5 annotation with a different encoding is ignored (no crash, existing behaviour)", () => {
    const k = katexEl({ annEnc: "application/x-mathml" });
    const root = E("DIV", [E("P", [T("Example: "), k, T(" done")])]);
    const out = domToMarkdown(root, () => "X");
    expect(typeof out).toBe("string");
    expect(out).toContain("Example:");
    expect(out).toContain("done");
  });

  it("M6 katex element with NO annotation: no crash, text not silently dropped", () => {
    const k = katexEl({ annEnc: null });
    const root = E("DIV", [E("P", [T("Example: "), k, T(" done")])]);
    const out = domToMarkdown(root, () => "X");
    expect(typeof out).toBe("string");
    expect(out).toContain("Example:");
    expect(out).toContain("123456"); // falls back to walking children, nothing dropped
  });

  it("M7 answer with no math at all: behaviour unchanged (list + bold + inline code)", () => {
    const root = E("DIV", [
      E("P", [T("Use "), E("STRONG", [T("slicing")]), T(" here "), E("CODE", [T("s[::-1]")]), T(".")]),
      E("OL", [E("LI", [T("one")]), E("LI", [T("two")])]),
    ]);
    expect(domToMarkdown(root, () => "X")).toBe(
      "Use **slicing** here " + TK + "s[::-1]" + TK + ".\n\n1. one\n2. two"
    );
  });
});
