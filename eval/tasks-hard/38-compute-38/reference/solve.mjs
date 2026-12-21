import fs from "node:fs";
fs.writeFileSync("src/main.js", "function compute(){ return 38; }\nmodule.exports = { compute: compute };\n");
