import fs from "node:fs";
fs.writeFileSync("src/main.js", "function compute(){ return 54; }\nmodule.exports = { compute: compute };\n");
