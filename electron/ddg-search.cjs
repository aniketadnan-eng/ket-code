"use strict";

const ENDPOINT = "https://html.duckduckgo.com/html/";
const MAX_QUERY_CHARS = 400;
const MAX_PAGE_CHARS = 1_000_000;
const CACHE_TTL_MS = 5 * 60_000;
const MIN_REQUEST_GAP_MS = 2500;
const cache = new Map();
let lastRequestAt = 0;
function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function decodeHtml(text) {
  return String(text ?? "")
    .replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)));
}
function clean(text) { return decodeHtml(String(text ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ")).trim(); }

function parseResults(html, limit = 5) {
  const page = String(html ?? "").slice(0, MAX_PAGE_CHARS);
  const rows = [];
  // Match result anchors by class and href regardless of attribute order. Search only
  // the page segment after each title anchor for a snippet, avoiding nested-div issues.
  const links = [...page.matchAll(/<a\b(?=[^>]*class=["'][^"']*result__a[^"']*["'])(?=[^>]*href=["']([^"']+)["'])[^>]*>([\s\S]*?)<\/a>/gi)];
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    let url;
    try {
      const resolved = new URL(decodeHtml(link[1]), ENDPOINT);
      const redirect = resolved.searchParams.get("uddg");
      url = redirect ? decodeURIComponent(redirect) : resolved.href;
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
    } catch { continue; }
    const end = links[i + 1]?.index ?? page.length;
    const segment = page.slice(link.index + link[0].length, end);
    const snippetMatch = segment.match(/<(?:a|div)[^>]+class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div)>/i);
    const item = { title: clean(link[2]), url, snippet: clean(snippetMatch?.[1] ?? "").slice(0, 500) };
    if (item.title && !rows.some((r) => r.url === item.url)) rows.push(item);
    if (rows.length >= Math.max(1, Math.min(8, Number(limit) || 5))) break;
  }
  return rows;
}

async function searchDuckDuckGo(query, { fetchImpl = globalThis.fetch, signal, timeoutMs = 10000, limit = 5, now = Date.now, sleep = wait } = {}) {
  const q = String(query ?? "").trim().replace(/\s+/g, " ").slice(0, MAX_QUERY_CHARS);
  if (q.length < 2) return { ok: false, error: "Search query must be at least 2 characters." };
  if (/\b(?:api[_-]?key|password|passwd|secret|access[_-]?token)\b\s*(?:is|=|:)/i.test(q) || /\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{20,})\b/.test(q)) {
    return { ok: false, error: "Search query looks like it contains a credential. It was not sent to DuckDuckGo." };
  }
  const cacheKey = `${q.toLowerCase()}|${Math.max(1, Math.min(8, Number(limit) || 5))}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > now()) return { ...cached.value, cached: true };
  const delay = Math.max(0, MIN_REQUEST_GAP_MS - (now() - lastRequestAt));
  if (delay) await sleep(delay);
  if (signal?.aborted) return { ok: false, error: "DuckDuckGo search cancelled before request." };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(1000, Math.min(15000, timeoutMs)));
  const abort = () => ctl.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const url = new URL(ENDPOINT);
    url.searchParams.set("q", q);
    lastRequestAt = now();
    const res = await fetchImpl(url, { signal: ctl.signal, headers: { "user-agent": "KetCode/5 (DuckDuckGo search)" } });
    if (res.status === 202) return { ok: false, status: 202, fallback: true, error: "DuckDuckGo soft-rate-limited this search (HTTP 202). Use news_fetch or try again later; no HTML scraping retry was attempted." };
    if (res.status === 403) return { ok: false, status: 403, fallback: true, error: "DuckDuckGo blocked this search (HTTP 403). Use news_fetch or a configured search provider; no bypass was attempted." };
    if (!res.ok) return { ok: false, status: res.status, fallback: true, error: `DuckDuckGo returned HTTP ${res.status}; try news_fetch instead.` };
    const html = String(await res.text()).slice(0, MAX_PAGE_CHARS);
    const results = parseResults(html, limit);
    const result = { ok: true, provider: "DuckDuckGo HTML", query: q, results, ...(results.length ? {} : { note: "No parseable results; DuckDuckGo may have changed its page format or requested a challenge." }) };
    if (results.length) cache.set(cacheKey, { expiresAt: now() + CACHE_TTL_MS, value: result });
    return result;
  } catch (error) {
    return { ok: false, fallback: true, error: `DuckDuckGo search failed: ${error?.name === "AbortError" ? "timeout or cancelled" : String(error?.message ?? error)}; try news_fetch instead.` };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function clearSearchCache() { cache.clear(); lastRequestAt = 0; }
module.exports = { ENDPOINT, MAX_QUERY_CHARS, CACHE_TTL_MS, MIN_REQUEST_GAP_MS, parseResults, searchDuckDuckGo, clearSearchCache };
