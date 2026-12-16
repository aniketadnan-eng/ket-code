// Writes dist/check.html + dist/test-bridge.js so check_ui.py can run against the
// real bundle with the test bridge (window.ketcode) defined before React mounts.
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..");
fs.copyFileSync(path.join(root, "test", "test-bridge.js"), path.join(root, "dist", "test-bridge.js"));
fs.writeFileSync(path.join(root, "dist", "check.html"), `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Ket Code</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self' http://127.0.0.1:*">
<link rel="stylesheet" href="/tokens.css">
<link rel="stylesheet" href="/mascot.css">
<link rel="stylesheet" href="/app.css">
</head><body><div id="root"></div>
<script src="/test-bridge.js"></script>
<script src="/app.js"></script>
</body></html>
`);
console.log("dist/check.html written");
