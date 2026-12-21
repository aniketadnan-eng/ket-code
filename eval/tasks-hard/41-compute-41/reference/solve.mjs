import fs from "node:fs";
fs.writeFileSync("src/main.js", "function compute(){ return 41; }\nmodule.exports = { compute: compute };\n");
