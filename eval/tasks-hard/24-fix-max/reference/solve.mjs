import fs from "node:fs";
fs.writeFileSync("src/main.js", "function max(a,b){ return a>b?a:b; }\nmodule.exports = { max: max };\n");
