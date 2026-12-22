// KetCode V5 — build: bundles the renderer + overlay and copies assets into dist/.
// Also emits dist/check.html (renderer + stub bridge) for offscreen UI checks in tests
// and the self-improvement reviewer.
const { build } = require("esbuild");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const dist = path.join(root, "dist");

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, "assets"), { recursive: true });

const common = {
  bundle: true,
  loader: { ".jsx": "jsx", ".png": "file", ".ico": "file" },
  jsx: "automatic",
  format: "iife",
  target: ["chrome130"],
  minify: process.env.MINIFY === "0" ? false : true,
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "info",
};

Promise.all([
  build({
    ...common,
    entryPoints: [path.join(root, "src/entry.jsx")],
    outfile: path.join(dist, "app.js"),
  }),
  build({
    ...common,
    entryPoints: [path.join(root, "src/overlay.jsx")],
    outfile: path.join(dist, "overlay.js"),
  }),
]).then(() => {
  // CSS imported from components (LiveBlock, the cat) is emitted by esbuild as dist/app.css. That is
  // also the name of the hand-written stylesheet below, so park it as components.css first.
  const emitted = path.join(dist, "app.css");
  if (fs.existsSync(emitted)) fs.renameSync(emitted, path.join(dist, "components.css"));
  else fs.writeFileSync(path.join(dist, "components.css"), "", "utf8");
  for (const f of ["index.html", "overlay.html", "tokens.css", "app.css", "mascot.css", "opencode.css"]) {
    fs.copyFileSync(path.join(root, "src", f), path.join(dist, f));
  }
  for (const f of ["ket-mascot.png", "ket-icon.ico"]) {
    fs.copyFileSync(path.join(root, "assets", f), path.join(dist, "assets", f));
  }
  // check page: the real bundle + a stub bridge (same shape as electron/preload.cjs)
  const bridge = fs.readFileSync(path.join(root, "test", "test-bridge.js"), "utf8");
  const checkHtml = `<!doctype html><html><head><meta charset="utf-8"><title>KetCode check</title>
<link rel="stylesheet" href="tokens.css"><link rel="stylesheet" href="mascot.css"><link rel="stylesheet" href="components.css"><link rel="stylesheet" href="app.css"><link rel="stylesheet" href="opencode.css"></head>
<body><div id="root"></div><script>${bridge}</script><script src="app.js"></script></body></html>`;
  fs.writeFileSync(path.join(dist, "check.html"), checkHtml, "utf8");
  console.log("renderer + overlay bundled → dist/");
}).catch((e) => { console.error(e.message); process.exit(1); });
