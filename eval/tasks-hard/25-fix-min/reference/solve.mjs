import fs from "node:fs";
fs.writeFileSync("src/main.js", "function min(a,b){ return a<b?a:b; }\nmodule.exports = { min: min };\n");
