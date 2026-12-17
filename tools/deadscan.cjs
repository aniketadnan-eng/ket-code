const fs = require("fs");
const path = require("path");

const roots = ["electron/engine", "electron"];
const files = [];
function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { if (e.name !== "bundled-skills") walk(p); }
    else if (/\.(cjs|js)$/.test(e.name)) files.push(p);
  }
}
roots.forEach(walk);

const text = files.map((f) => fs.readFileSync(f, "utf8")).join("\n");
const skip = new Set(["main.cjs"]);
const dead = [];
const stripExt = (b) => b.replace(/\.(cjs|js)$/, "");
for (const f of files) {
  const base = path.basename(f);
  if (skip.has(base)) continue;
  // match the basename with or without extension, as a whole token (require path / string ref)
  const stem = stripExt(base);
  const n = (text.match(new RegExp("(^|[^A-Za-z0-9_])" + stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(\\.(cjs|js))?([^A-Za-z0-9_]|$)", "g")) || []).length;
  if (n <= 1) dead.push(f); // only its own definition mentions it
}
console.log("production files:", files.length, "| name appears only in its own file:", dead.length);
dead.forEach((f) => console.log("  ", f));
