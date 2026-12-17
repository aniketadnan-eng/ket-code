const fs = require("fs");
const path = require("path");

// Report exports in electron/*.cjs that no other file references by name.
const roots = ["electron/engine", "electron"];
const files = [];
function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { if (e.name !== "bundled-skills") walk(p); }
    else if (e.name.endsWith(".cjs")) files.push(p);
  }
}
roots.forEach(walk);

const all = files.map((f) => ({ f, text: fs.readFileSync(f, "utf8") }));
const corpus = all.map((x) => x.text).join("\n");

function exportsOf(text) {
  // capture `module.exports = { a, b, c }` and `module.exports = { a, b }` multiline
  const out = [];
  const re = /module\.exports\s*=\s*\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(text))) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop().trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) out.push(name);
    }
  }
  return out;
}

const unused = [];
for (const { f, text } of all) {
  if (path.basename(f) === "main.cjs") continue;
  for (const name of exportsOf(text)) {
    // count occurrences of the name outside this file's export block
    const re = new RegExp("\\b" + name.replace(/[$]/g, "\\$") + "\\b", "g");
    let count = 0;
    let m;
    while ((m = re.exec(corpus))) count++;
    if (count <= 1) unused.push([f, name]);
  }
}
console.log("possibly-unused exports (name appears once, in its own export block):");
unused.slice(0, 60).forEach(([f, n]) => console.log("  ", path.basename(f), "->", n));
console.log("total:", unused.length);
