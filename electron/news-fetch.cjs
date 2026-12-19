"use strict";

const GOOGLE_RSS = "https://news.google.com/rss/search";
const HN_API = "https://hn.algolia.com/api/v1/search_by_date";
const CACHE_TTL_MS = 10 * 60_000;
const cache = new Map();
let lastGoogleAt = 0;
let lastHnAt = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_RSS_ITEMS = 100;
const decode = (s) => String(s ?? "")
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
  .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
  .replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
  .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
  .replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
function tag(xml, name) {
  const m = String(xml).match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, "i"));
  return m ? decode(m[1]) : "";
}
function cleanSnippet(raw, title, source) {
  let text = decode(raw);
  for (const prefix of [title, source].filter(Boolean)) {
    if (text.toLowerCase().startsWith(String(prefix).toLowerCase())) {
      text = text.slice(String(prefix).length).replace(/^\s*(?:[-|:–—]\s*)?/, "");
    }
  }
  return text.slice(0, 300);
}
async function readBoundedBody(res, maxBytes = MAX_RESPONSE_BYTES) {
  const announced = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(announced) && announced > maxBytes) throw new Error(`response exceeds ${maxBytes} byte limit`);
  if (!res.body?.getReader) {
    const text = String(await res.text());
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error(`response exceeds ${maxBytes} byte limit`);
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`response exceeds ${maxBytes} byte limit`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock?.(); }
  return Buffer.concat(chunks, total).toString("utf8");
}
function parseGoogleRss(xml, { sinceMs = 7 * 86400000, nowMs = Date.now(), limit = 5 } = {}) {
  const rows = [];
  let scanned = 0;
  for (const m of String(xml ?? "").matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)) {
    if (++scanned > MAX_RSS_ITEMS) break;
    const block = m[1];
    const title = tag(block, "title");
    const url = tag(block, "link");
    const publishedAt = Date.parse(tag(block, "pubDate"));
    if (!title || !url || !Number.isFinite(publishedAt) || publishedAt > nowMs || publishedAt < nowMs - sinceMs) continue;
    let parsed;
    try { parsed = new URL(url); } catch { continue; }
    if (parsed.protocol !== "https:") continue;
    const source = tag(block, "source");
    const publisher = source || parsed.hostname;
    rows.push({ title, url: parsed.href, source: publisher, urlIsGoogleNewsRedirect: parsed.hostname === "news.google.com", publishedAt: new Date(publishedAt).toISOString(), publishedDate: new Date(publishedAt).toISOString().slice(0, 10), snippet: cleanSnippet(tag(block, "description"), title, publisher) });
    if (rows.length >= limit) break;
  }
  return rows;
}
function parseHn(data, { sinceMs = 7 * 86400000, nowMs = Date.now(), limit = 5 } = {}) {
  const hits = Array.isArray(data?.hits) ? data.hits : [];
  return hits.flatMap((hit) => {
    const title = String(hit?.title ?? hit?.story_title ?? "").trim();
    const url = String(hit?.url ?? hit?.story_url ?? `https://news.ycombinator.com/item?id=${encodeURIComponent(hit?.objectID ?? "")}`).trim();
    const publishedAt = Date.parse(hit?.created_at ?? "");
    if (!title || !Number.isFinite(publishedAt) || publishedAt > nowMs || publishedAt < nowMs - sinceMs) return [];
    try { if (new URL(url).protocol !== "https:") return []; } catch { return []; }
    return [{ title, url, source: "Hacker News", publishedAt: new Date(publishedAt).toISOString(), publishedDate: new Date(publishedAt).toISOString().slice(0, 10), snippet: decode(hit?.story_text ?? "").slice(0, 300), points: Number(hit?.points) || 0 }];
  }).slice(0, limit);
}
function sensitiveQuery(q) {
  return /\b(?:api[_-]?key|password|passwd|secret|access[_-]?token)\b\s*(?:is|=|:)/i.test(q) || /\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{20,})\b/.test(q);
}
async function fetchNews(query, { fetchImpl = globalThis.fetch, signal, now = Date.now, sleepImpl = sleep, windowDays = 7, limit = 5, timeoutMs = 9000 } = {}) {
  const q = String(query ?? "").trim().replace(/\s+/g, " ").slice(0, 300);
  if (q.length < 2) return { ok: false, error: "News query must be at least 2 characters." };
  if (sensitiveQuery(q)) return { ok: false, error: "Query appears to contain credentials; no news request was sent." };
  const requestedDays = Number(windowDays);
  const days = Math.max(1, Math.min(30, Number.isFinite(requestedDays) ? requestedDays : 7));
  const n = Math.max(1, Math.min(8, Number(limit) || 5));
  const nowMs = now();
  const key = `${q.toLowerCase()}|${days}|${n}`;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > nowMs) return { ...cached.value, cached: true };
  const ctl = new AbortController();
  const onAbort = () => ctl.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const fetchSource = async (kind) => {
    try {
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { name: "AbortError" });
      const last = kind === "google" ? lastGoogleAt : lastHnAt;
      const gap = Math.max(0, 1200 - (now() - last));
      if (gap) await sleepImpl(gap);
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { name: "AbortError" });
      let url;
      if (kind === "google") {
        url = new URL(GOOGLE_RSS);
        url.searchParams.set("q", `${q} when:${days}d`);
        url.searchParams.set("hl", "en-US"); url.searchParams.set("gl", "US"); url.searchParams.set("ceid", "US:en");
        lastGoogleAt = now();
      } else {
        url = new URL(HN_API);
        url.searchParams.set("query", q);
        url.searchParams.set("tags", "story");
        url.searchParams.set("numericFilters", `created_at_i>${Math.floor((nowMs - days * 86400000) / 1000)}`);
        url.searchParams.set("hitsPerPage", String(n));
        lastHnAt = now();
      }
      const res = await fetchImpl(url, { signal: ctl.signal, headers: { accept: kind === "google" ? "application/rss+xml, application/xml" : "application/json", "user-agent": "KetCode/5 news search" } });
      if (res.status === 429) return { ok: false, error: `${kind === "google" ? "Google News RSS" : "Hacker News Algolia"} rate-limited this request (HTTP 429); cached results may be available, otherwise retry later.` };
      if (!res.ok) return { ok: false, error: `${kind === "google" ? "Google News RSS" : "Hacker News Algolia"} returned HTTP ${res.status}.` };
      const raw = await readBoundedBody(res);
      const rows = kind === "google" ? parseGoogleRss(raw, { sinceMs: days * 86400000, nowMs, limit: n }) : parseHn(JSON.parse(raw), { sinceMs: days * 86400000, nowMs, limit: n });
      return { ok: true, items: rows };
    } catch (error) { return { ok: false, error: `${kind === "google" ? "Google News" : "Hacker News"}: ${error?.name === "AbortError" ? "timeout or cancelled" : String(error?.message ?? error)}` }; }
  };
  try {
    const [google, hn] = await Promise.all([fetchSource("google"), fetchSource("hn")]);
    const result = { ok: google.ok || hn.ok, query: q, windowDays: days, googleNews: google.items ?? [], hackerNews: hn.items ?? [], errors: [google.error, hn.error].filter(Boolean) };
    if (result.ok) cache.set(key, { expiresAt: now() + CACHE_TTL_MS, value: result });
    return result;
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
}
function clearNewsCache() { cache.clear(); lastGoogleAt = 0; lastHnAt = 0; }
module.exports = { GOOGLE_RSS, HN_API, CACHE_TTL_MS, MAX_RESPONSE_BYTES, MAX_RSS_ITEMS, parseGoogleRss, parseHn, fetchNews, clearNewsCache };
