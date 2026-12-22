import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { ENDPOINT, BING_ENDPOINT, parseResults, parseBingResults, unwrapBingUrl, searchDuckDuckGo, clearSearchCache } = require("../electron/ddg-search.cjs");
const { findTool } = require("../electron/tools.cjs");

const PAGE = `
<div class="result results_links results_links_deep">
  <h2><a rel="nofollow" class="result__a" href="https://example.com/news?a=1&amp;b=2">Latest <b>AI</b> news</a></h2>
  <a class="result__snippet">A recent development &amp; details.</a>
</div>
<div class="result results_links">
  <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fstory">Second result</a>
  <div class="result__snippet">Another summary</div>
</div>`;

const BING_PAGE = `
<ol id="b_results">
<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&amp;&amp;p=1&amp;u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS9taW5pdHJvbg&amp;ntb=1">Minitron pruning</a></h2>
<div class="b_caption"><p>Pruned models keep most reasoning quality.</p></div></li>
<li class="b_algo"><h2><a href="https://sheared.example.org/post">Sheared LLaMA</a></h2>
<p class="b_lineclamp2">Structured pruning results.</p></li>
</ol>`;

describe("DuckDuckGo search", () => {
  it("extracts titles, snippets and decoded result links", () => {
    expect(parseResults(PAGE)).toEqual([
      { title: "Latest AI news", url: "https://example.com/news?a=1&b=2", snippet: "A recent development & details." },
      { title: "Second result", url: "https://example.org/story", snippet: "Another summary" },
    ]);
  });
  it("uses the fixed DuckDuckGo endpoint, bounds results and returns structured output", async () => {
    const fetchImpl = vi.fn(async (url) => {
      expect(new URL(url).origin + new URL(url).pathname).toBe(ENDPOINT);
      expect(new URL(url).searchParams.get("q")).toBe("latest AI news");
      return { ok: true, status: 200, text: async () => PAGE };
    });
    clearSearchCache();
    const result = await searchDuckDuckGo(" latest   AI news ", { fetchImpl, limit: 1, sleep: async () => {} });
    expect(result.ok).toBe(true);
    expect(result.results).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("rejects empty queries and reports provider failures without throwing", async () => {
    expect((await searchDuckDuckGo(" ", { fetchImpl: vi.fn() })).ok).toBe(false);
    const guardedFetch = vi.fn();
    expect((await searchDuckDuckGo("api_key=sk-abcdefghijklmnop", { fetchImpl: guardedFetch })).error).toMatch(/not sent/);
    expect(guardedFetch).not.toHaveBeenCalled();
    clearSearchCache();
    const r = await searchDuckDuckGo("test query", { fetchImpl: async () => ({ ok: false, status: 503 }), sleep: async () => {} });
    expect(r.error).toContain("HTTP 503");
  });
  it("caches identical queries and rate-limits distinct requests", async () => {
    clearSearchCache();
    let now = 50000;
    const sleep = vi.fn(async () => {});
    const fetchImpl = vi.fn(async (url) => {
      // The adapter passes a URL object; route by host so Bing hits stay distinct.
      const host = String(url && url.href ? url.href : url).includes("bing.com") ? "bing" : "ddg";
      return { ok: true, status: 200, text: async () => (host === "bing" ? BING_PAGE : PAGE) };
    });
    const opts = { fetchImpl, now: () => now, sleep };
    const first = await searchDuckDuckGo("cache key query", opts);
    const second = await searchDuckDuckGo("CACHE KEY QUERY", opts);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
    await searchDuckDuckGo("different query", opts);
    expect(sleep).toHaveBeenCalledWith(2500);
  });
  it.each([202, 403])("falls back to Bing when DuckDuckGo soft-blocks with HTTP %s", async (status) => {
    clearSearchCache();
    const fetchImpl = vi.fn(async (url) => {
      const host = String(url && url.href ? url.href : url).includes("bing.com") ? "bing" : "ddg";
      if (host === "bing") return { ok: true, status: 200, text: async () => BING_PAGE };
      return { ok: false, status, text: async () => "<html>bot challenge</html>" };
    });
    const result = await searchDuckDuckGo(`status ${status} query`, { fetchImpl, sleep: async () => {} });
    expect(result.ok).toBe(true);
    expect(result.provider).toBe("Bing HTML");
    expect(result.note).toContain(`HTTP ${status}`);
    expect(result.results.length).toBeGreaterThan(0);
  });
  it("unwraps Bing redirect URLs and parses Bing result blocks", () => {
    expect(unwrapBingUrl("https://example.com/direct")).toBe("https://example.com/direct");
    const wrapped = "https://www.bing.com/ck/a?!&&p=x&u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS9hL2I&ntb=1";
    expect(unwrapBingUrl(wrapped)).toBe("https://example.com/a/b");
    const parsed = parseBingResults(BING_PAGE, 5);
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed[0]).toHaveProperty("title");
    expect(parsed[0]).toHaveProperty("url");
    expect(new URL(parsed[0].url).protocol).toBe("https:");
  });
  it("is exposed as a built-in model tool and uses the bounded DDG adapter", async () => {
    const tool = findTool("web_search");
    expect(tool).toBeTruthy();
    expect(tool.description).toMatch(/DuckDuckGo/);
    const original = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => PAGE });
    try {
      const result = await tool.run({ query: "latest AI", limit: 2 }, { signal: undefined });
      expect(result.provider).toBe("DuckDuckGo HTML");
      expect(result.results).toHaveLength(2);
    } finally { globalThis.fetch = original; }
  });
});
