"use strict";

/**
 * Small pure helpers for the file tools: glob matching, the `glob` tool itself,
 * and a line-level change count so edit/write results can report "+9 −3".
 */

const fs = require("node:fs");
const path = require("node:path");

/** Convert a glob (`**`, `*`, `?`, `{a,b}`) to a RegExp over forward-slash paths. */
function globToRegExp(glob) {
  const g = String(glob || "").replace(/\\/g, "/");
  let re = "";
  let i = 0;
  let braceDepth = 0;
  while (i < g.length) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        // `**/` matches zero or more directories; a trailing `**` matches everything.
        if (g[i + 2] === "/") { re += "(?:.*/)?"; i += 3; continue; }
        re += ".*"; i += 2; continue;
      }
      re += "[^/]*"; i += 1; continue;
    }
    if (c === "?") { re += "[^/]"; i += 1; continue; }
    if (c === "{") { braceDepth += 1; re += "(?:"; i += 1; continue; }
    if (c === "}" && braceDepth > 0) { braceDepth -= 1; re += ")"; i += 1; continue; }
    if (c === "," && braceDepth > 0) { re += "|"; i += 1; continue; }
    re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
    i += 1;
  }
  while (braceDepth > 0) { re += ")"; braceDepth -= 1; }
  return new RegExp(`^${re}$`, "i");
}

/** A pattern without `/` matches the file name anywhere (ripgrep-style); otherwise the relative path. */
function makeGlobMatcher(glob) {
  const g = String(glob || "").trim().replace(/\\/g, "/");
  if (!g) return () => true;
  const re = globToRegExp(g.startsWith("./") ? g.slice(2) : g);
  const nameOnly = !g.includes("/");
  return (relPosix) => (nameOnly ? re.test(relPosix.split("/").pop()) : re.test(relPosix));
}

/**
 * @param {string} projectDir
 * @param {string} rootDir      absolute directory to search under
 * @param {{pattern:string, limit?:number}} args
 * @param {(dir:string, acc:string[], max:number)=>string[]} walk
 */
function executeGlob(projectDir, rootDir, args, walk) {
  const pattern = String(args?.pattern ?? "").trim();
  if (!pattern) return { ok: false, error: "pattern is required (for example **/*.test.mjs or src/**/*.{js,jsx})" };
  let stat;
  try { stat = fs.statSync(rootDir); } catch { return { ok: false, error: `Search path not found: ${rootDir}` }; }
  if (!stat.isDirectory()) return { ok: false, error: `Not a directory: ${rootDir}` };
  const limit = Math.max(1, Math.min(500, Number(args?.limit) || 200));
  const match = makeGlobMatcher(pattern);
  const hits = [];
  for (const file of walk(rootDir, [], 20000)) {
    const rel = path.relative(rootDir, file).split(path.sep).join("/");
    if (!match(rel)) continue;
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch { /* vanished */ }
    hits.push({ rel: path.relative(projectDir, file).split(path.sep).join("/"), mtime });
  }
  hits.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));
  const files = hits.slice(0, limit).map((h) => h.rel);
  return {
    ok: true,
    files,
    count: hits.length,
    truncated: hits.length > limit,
    summary: `${hits.length} file(s) match ${pattern}${hits.length > limit ? ` (showing newest ${limit})` : ""}`,
  };
}

/** Lines added/removed between two texts, ignoring the unchanged head and tail. */
function lineDelta(before, after) {
  const a = String(before ?? "").split(/\r?\n/);
  const b = String(after ?? "").split(/\r?\n/);
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s += 1;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea -= 1; eb -= 1; }
  return { removed: ea - s, added: eb - s };
}

module.exports = { globToRegExp, makeGlobMatcher, executeGlob, lineDelta };
