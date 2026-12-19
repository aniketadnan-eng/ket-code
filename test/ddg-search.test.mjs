import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { ENDPOINT, parseResults, searchDuckDuckGo, clearSearchCache } = require("../electron/ddg-search.cjs");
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
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => PAGE }));
    const opts = { fetchImpl, now: () => now, sleep };
    const first = await searchDuckDuckGo("cache key query", opts);
    const second = await searchDuckDuckGo("CACHE KEY QUERY", opts);
    expect(first.cached).toBeUndefined();
    expect(second.cached).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
    await searchDuckDuckGo("different query", opts);
    expect(sleep).toHaveBeenCalledWith(2500);
  });
  it.each([202, 403])("treats HTTP %s as a soft block and gives a clear fallback", async (status) => {
    clearSearchCache();
    const result = await searchDuckDuckGo(`status ${status} query`, { fetchImpl: async () => ({ ok: true, status }), sleep: async () => {} });
    expect(result.fallback).toBe(true);
    expect(result.error).toMatch(status === 202 ? /soft-rate-limited/ : /blocked/);
    expect(result.error).toContain("news_fetch");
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
