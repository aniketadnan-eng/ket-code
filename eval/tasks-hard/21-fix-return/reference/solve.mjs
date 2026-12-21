import fs from "node:fs";
fs.writeFileSync("src/main.js", "function f(){ return 2; }\nmodule.exports = { f: f };\n");
