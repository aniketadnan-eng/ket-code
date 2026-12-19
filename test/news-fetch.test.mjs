import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const news = require("../electron/news-fetch.cjs");
const NOW = Date.parse("2026-12-19T12:00:00Z");
const RSS = `<rss><channel><item><title><![CDATA[Qwen <b>news</b>]]></title><link>https://example.com/story?a=1&amp;b=2</link><pubDate>Fri, 19 Dec 2026 10:00:00 GMT</pubDate><source>Example News</source><description>Recent update</description></item><item><title>Stale</title><link>https://example.com/old</link><pubDate>Fri, 01 Jan 2021 10:00:00 GMT</pubDate></item><item><title>No date</title><link>https://example.com/no-date</link></item></channel></rss>`;
const HN = { hits: [
  { title: "A current engineering story", url: "https://example.org/hn", created_at: "2026-12-19T09:00:00Z", points: 42, story_text: "Details" },
  { title: "An old story", url: "https://example.org/old", created_at: "2020-01-01T00:00:00Z" },
] };

describe("free dated news fetch", () => {
  it("keeps only dated Google RSS items inside the requested window", () => {
    const rows = news.parseGoogleRss(RSS, { nowMs: NOW, sinceMs: 7 * 86400000 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Qwen news", publishedDate: "2026-12-19", source: "Example News" });
  });
  it("keeps only recent HN stories and returns explicit dates", () => {
    expect(news.parseHn(HN, { nowMs: NOW, sinceMs: 7 * 86400000 })).toEqual([
      expect.objectContaining({ title: "A current engineering story", publishedDate: "2026-12-19", points: 42 }),
    ]);
  });
  it("queries fixed free endpoints in parallel and caches successful results", async () => {
    news.clearNewsCache();
    let now = NOW;
    const urls = [];
    const fetchImpl = vi.fn(async (url) => {
      urls.push(new URL(url));
      if (String(url).startsWith(news.GOOGLE_RSS)) return { ok: true, status: 200, text: async () => RSS };
      return { ok: true, status: 200, text: async () => JSON.stringify(HN) };
    });
    const options = { fetchImpl, now: () => now, sleepImpl: async () => {} };
    const first = await news.fetchNews("Qwen local inference", options);
    expect(first.ok).toBe(true);
    expect(first.googleNews).toHaveLength(1);
    expect(first.hackerNews).toHaveLength(1);
    expect(urls.map((u) => u.hostname).sort()).toEqual(["hn.algolia.com", "news.google.com"]);
    const second = await news.fetchNews("QWEN LOCAL INFERENCE", options);
    expect(second.cached).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it("uses encoded supported date filters, clamps nonpositive windows, and handles 429 explicitly", async () => {
    news.clearNewsCache();
    const urls = [];
    const fetchImpl = vi.fn(async (url) => {
      urls.push(new URL(url));
      return { ok: false, status: 429, text: async () => "" };
    });
    const result = await news.fetchNews("recent robotics", { fetchImpl, windowDays: 0, now: () => NOW, sleepImpl: async () => {} });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toMatch(/HTTP 429/);
    const googleUrl = urls.find((url) => url.hostname === "news.google.com");
    const hnUrl = urls.find((url) => url.hostname === "hn.algolia.com");
    expect(googleUrl.searchParams.get("q")).toBe("recent robotics when:1d");
    expect(googleUrl.search).toContain("when%3A1d");
    expect(hnUrl.pathname).toBe("/api/v1/search_by_date");
    expect(hnUrl.searchParams.get("tags")).toBe("story");
    expect(hnUrl.search).toContain("%3E");
  });
  it("decodes numeric XML entities and rejects future-dated RSS items", () => {
    const xml = `<rss><item><title>News &#x26; AI &#39;26</title><link>https://example.org/new</link><pubDate>Sat, 20 Dec 2026 12:00:00 GMT</pubDate></item></rss>`;
    expect(news.parseGoogleRss(xml, { nowMs: NOW, sinceMs: 86400000 })).toEqual([]);
    const current = xml.replace("Sat, 20 Dec 2026 12:00:00 GMT", "Fri, 19 Dec 2026 12:00:00 GMT");
    expect(news.parseGoogleRss(current, { nowMs: NOW, sinceMs: 86400000 })[0].title).toBe("News & AI '26");
  });
  it("rejects oversized buffered response bodies", async () => {
    news.clearNewsCache();
    const tooLarge = "x".repeat(news.MAX_RESPONSE_BYTES + 1);
    const result = await news.fetchNews("oversized response test", { fetchImpl: async () => ({ ok: true, status: 200, text: async () => tooLarge }), sleepImpl: async () => {} });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toMatch(/exceeds 1000000 byte limit/);
  });
  it("rejects likely credentials before making a network request", async () => {
    const fetchImpl = vi.fn();
    const result = await news.fetchNews("api_key=sk-abcdefghijklmnop", { fetchImpl });
    expect(result.error).toMatch(/no news request was sent/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
