import fs from "node:fs";
fs.writeFileSync("src/main.js", "function dbl(x){ return x*2; }\nmodule.exports = { dbl: dbl };\n");
