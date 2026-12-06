import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { domToMarkdown } = require("../electron/webconsult.cjs");
const TK = String.fromCharCode(96);
const T = (s) => ({ nodeType: 3, textContent: s });
const E = (tag, kids = [], attrs = {}) => ({ nodeType: 1, tagName: tag, childNodes: kids, getAttribute: (k) => (k in attrs ? attrs[k] : null) });
describe("patch16 domToMarkdown", () => {
  it("T1 heading, bold, inline code", () => {
    const root = E("DIV", [E("H3", [T("1. Simple")]), E("P", [T("Use "), E("STRONG", [T("slicing")]), T(" here "), E("CODE", [T("s[::-1]")]), T(".")])]);
    expect(domToMarkdown(root, () => "X")).toBe("### 1. Simple\n\nUse **slicing** here " + TK + "s[::-1]" + TK + ".");
  });
  it("T2 nested lists", () => {
    const root = E("DIV", [E("OL", [E("LI", [T("one")]), E("LI", [T("two"), E("UL", [E("LI", [T("sub")])])])]), E("UL", [E("LI", [T("x")])])]);
    expect(domToMarkdown(root, () => "X")).toBe("1. one\n2. two\n  - sub\n\n- x");
  });
  it("T3 code wrapper goes to onCode", () => {
    const W = E("DIV", [], { "data-code-block": "true" });
    let seen = null;
    const root = E("DIV", [E("P", [T("a")]), W, E("P", [T("b")])]);
    const out = domToMarkdown(root, (n) => { seen = n; return "FENCED"; });
    expect(out).toBe("a\n\nFENCED\n\nb");
    expect(seen).toBe(W);
  });
  it("T4 buttons and svg are skipped", () => {
    const root = E("DIV", [E("P", [T("hi")]), E("BUTTON", [T("Copy")]), E("svg"), E("P", [T("yo")])]);
    expect(domToMarkdown(root, () => "X")).toBe("hi\n\nyo");
  });
  it("T5 table", () => {
    const root = E("DIV", [E("TABLE", [E("TBODY", [E("TR", [E("TH", [T("A")]), E("TH", [T("B")])]), E("TR", [E("TD", [T("1")]), E("TD", [T("2")])])])])]);
    expect(domToMarkdown(root, () => "X")).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |");
  });
  it("T6 empty inputs", () => {
    expect(domToMarkdown(E("DIV", []), () => "X")).toBe("");
    expect(domToMarkdown(E("DIV", [E("P", [E("CODE", [])])]), () => "X")).toBe("");
  });
  it("T7 bold with trailing space inside", () => {
    const root = E("DIV", [E("DIV", [E("STRONG", [T("Note: ")]), T("text")])]);
    expect(domToMarkdown(root, () => "X")).toBe("**Note:** text");
  });
  it("T8 source guard", () => {
    const src = domToMarkdown.toString();
    expect(src.includes(String.fromCharCode(96))).toBe(false);
    expect(src.includes(String.fromCharCode(36) + String.fromCharCode(123))).toBe(false);
    expect(src.includes(String.fromCharCode(92))).toBe(false);
  });
});
