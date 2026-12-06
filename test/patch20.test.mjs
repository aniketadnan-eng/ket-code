import { describe, it, expect } from "vitest";
import { highlightCode, highlightBlocks } from "../src/highlight.js";
const plain = (h) => h.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
describe("patch 20 - syntax highlighter", () => {
  it("T1 keyword and function name get spans", () => {
    const h = highlightCode("def reverse(s):");
    expect(h).toContain("<span class=\"tk-k\">def</span>");
    expect(h).toContain("<span class=\"tk-f\">reverse</span>");
  });
  it("T2 string gets a span with escaped quotes", () => {
    expect(highlightCode("print(\"hi\")")).toContain("<span class=\"tk-s\">&quot;hi&quot;</span>");
  });
  it("T3 comment and number get spans", () => {
    const h = highlightCode("x = 12  # note");
    expect(h).toContain("<span class=\"tk-n\">12</span>");
    expect(h).toContain("<span class=\"tk-c\"># note</span>");
  });
  it("T4 html special characters are escaped", () => {
    const h = highlightCode("a < b && c > d");
    expect(h).not.toContain("a < b");
    expect(h).toContain("&lt;");
    expect(h).toContain("&gt;");
    expect(h).toContain("&amp;&amp;");
  });
  it("T5 text is preserved exactly (indent, blank lines, quotes)", () => {
    const sample = "def f(a):\n    if a < 1: # it\x27s \"x\"\n        return \"a\" + \x27b\x27\n\n    return 3.5\n";
    expect(plain(highlightCode(sample))).toBe(sample);
  });
  it("T6 keywords inside a string or comment are not highlighted", () => {
    expect(highlightCode("\"def return\"")).not.toContain("tk-k");
    expect(highlightCode("# return def")).not.toContain("tk-k");
  });
  it("T7 huge input is returned plain", () => {
    const big = "def ".repeat(8000);
    const h = highlightCode(big);
    expect(h).not.toContain("<span");
    expect(h.length).toBe(big.length);
  });
  it("T8 null and undefined give an empty string", () => {
    expect(highlightCode(null)).toBe("");
    expect(highlightCode(undefined)).toBe("");
  });
  it("T9 highlightBlocks touches only pre code", () => {
    const html = "<p>def x</p><p><code>def</code></p><pre><code class=\"language-python\">def f():\n  return &quot;a&quot; &lt; 1\n</code></pre>";
    const out = highlightBlocks(html);
    expect(out).toContain("<p>def x</p>");
    expect(out).toContain("<p><code>def</code></p>");
    expect(out).toContain("<code class=\"language-python\">");
    expect(out).toContain("tk-k");
    expect(plain(out.split("<pre>")[1])).toBe("def f():\n  return \"a\" < 1\n");
  });
});
