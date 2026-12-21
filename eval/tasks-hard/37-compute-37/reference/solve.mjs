import fs from "node:fs";
fs.writeFileSync("src/main.js", "function compute(){ return 37; }\nmodule.exports = { compute: compute };\n");
