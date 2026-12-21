import fs from "node:fs";
fs.writeFileSync("src/main.js", "function compute(){ return 33; }\nmodule.exports = { compute: compute };\n");
