import fs from "node:fs";
const p1 = "src/math.js"; const p2 = "src/text.js";
fs.writeFileSync(p1, "exports.add = (a, b) => a + b;\n");
fs.writeFileSync(p2, "exports.shout = (s) => s.toUpperCase();\n");
