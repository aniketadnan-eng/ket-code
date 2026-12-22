"use strict";

const ENDPOINT = "https://html.duckduckgo.com/html/";
// DuckDuckGo answers bare automated clients with an HTTP 202 bot challenge, so Bing
// HTML is wired in as a real fallback provider rather than only reporting the block.
const BING_ENDPOINT = "https://www.bing.com/search/";
const BING_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const MAX_QUERY_CHARS = 400;
const MAX_PAGE_CHARS = 1_000_000;
const CACHE_TTL_MS = 5 * 60_000;
const MIN_REQUEST_GAP_MS = 2500;
const cache = new Map();
let lastRequestAt = 0;
let lastBingRequestAt = 0;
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

// Bing wraps destinations in /ck/a redirect URLs whose "u" param holds url-safe
// base64 (with an "a1" prefix). Unwrap so callers receive the real page URL.
function unwrapBingUrl(raw) {
  const text = String(raw ?? "").trim();
  if (!/^https?:\/\//i.test(text)) return text;
  try {
    const encoded = new URL(text).searchParams.get("u");
    if (!encoded) return text;
    let b64 = encoded.replace(/^a\d/, "").replace(/-/g, "+").replace(/_/g, "/");
    if (b64.length % 4) b64 += "=".repeat(4 - (b64.length % 4));
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    return /^https?:\/\//i.test(decoded) ? decoded : text;
  } catch {
    return text;
  }
}

function parseBingResults(html, limit = 5) {
  const page = String(html ?? "").slice(0, MAX_PAGE_CHARS);
  const rows = [];
  for (const block of page.split(/<li class="b_algo"/i).slice(1)) {
    const anchor = block.match(/<h2><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!anchor) continue;
    const caption = block.match(/<p class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i)
      || block.match(/<div class="b_caption"[^>]*>([\s\S]*?)<\/div>/i);
    const item = {
      title: clean(anchor[2]),
      url: unwrapBingUrl(decodeHtml(anchor[1])),
      snippet: clean(caption?.[1] ?? "").slice(0, 500),
    };
    if (item.title && item.url && !rows.some((r) => r.url === item.url)) rows.push(item);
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
    // Any non-success from DuckDuckGo drops through to Bing rather than dead-ending.
    if (res.ok) {
      const html = String(await res.text()).slice(0, MAX_PAGE_CHARS);
      const results = parseResults(html, limit);
      if (results.length) {
        const result = { ok: true, provider: "DuckDuckGo HTML", query: q, results, cached: false };
        cache.set(cacheKey, { expiresAt: now() + CACHE_TTL_MS, value: result });
        return result;
      }
    }
    const ddgStatus = res.status;
    const bing = await searchBing(q, { fetchImpl, signal, timeoutMs, limit, now, sleep });
    if (bing.ok) {
      cache.set(cacheKey, { expiresAt: now() + CACHE_TTL_MS, value: bing });
      return { ...bing, note: `DuckDuckGo returned no usable results (HTTP ${ddgStatus}); served from Bing instead.` };
    }
    return { ok: false, status: ddgStatus, fallback: true, provider: "bing", error: `DuckDuckGo returned HTTP ${ddgStatus} and the Bing fallback also failed: ${bing.error}` };
  } catch (error) {
    const bing = await searchBing(q, { fetchImpl, signal, timeoutMs, limit, now, sleep });
    if (bing.ok) {
      cache.set(cacheKey, { expiresAt: now() + CACHE_TTL_MS, value: bing });
      return { ...bing, note: `DuckDuckGo request failed (${error?.message ?? error}); served from Bing instead.` };
    }
    return { ok: false, fallback: true, provider: "bing", error: `DuckDuckGo failed (${error?.name === "AbortError" ? "timeout or cancelled" : String(error?.message ?? error)}) and Bing also failed: ${bing.error}` };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function searchBing(query, { fetchImpl = globalThis.fetch, signal, timeoutMs = 10000, limit = 5, now = Date.now, sleep = wait } = {}) {
  const q = String(query ?? "").trim().replace(/\s+/g, " ").slice(0, MAX_QUERY_CHARS);
  const delay = Math.max(0, MIN_REQUEST_GAP_MS - (now() - lastBingRequestAt));
  if (delay) await sleep(delay);
  if (signal?.aborted) return { ok: false, error: "Bing search cancelled before request.", provider: "bing" };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(1000, Math.min(15000, timeoutMs)));
  const abort = () => ctl.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const url = new URL(BING_ENDPOINT);
    url.searchParams.set("q", q);
    lastBingRequestAt = now();
    const res = await fetchImpl(url, { signal: ctl.signal, headers: { "user-agent": BING_USER_AGENT, accept: "text/html,application/xhtml+xml" } });
    if (!res.ok) return { ok: false, status: res.status, provider: "bing", error: `Bing returned HTTP ${res.status}.` };
    const html = String(await res.text()).slice(0, MAX_PAGE_CHARS);
    const results = parseBingResults(html, limit);
    // cached is intentionally omitted on a fresh fetch so callers can tell a cache
    // hit (cached: true) from a live result (no cached field).
    return { ok: true, provider: "Bing HTML", query: q, results, ...(results.length ? {} : { note: "No parseable Bing results." }) };
  } catch (error) {
    return { ok: false, provider: "bing", error: `Bing search failed: ${error?.name === "AbortError" ? "timeout or cancelled" : String(error?.message ?? error)}.` };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function clearSearchCache() { cache.clear(); lastRequestAt = 0; lastBingRequestAt = 0; }
module.exports = { ENDPOINT, BING_ENDPOINT, MAX_QUERY_CHARS, CACHE_TTL_MS, MIN_REQUEST_GAP_MS, parseResults, parseBingResults, unwrapBingUrl, searchDuckDuckGo, searchBing, clearSearchCache };
