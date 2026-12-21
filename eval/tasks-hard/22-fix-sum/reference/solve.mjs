import fs from "node:fs";
fs.writeFileSync("src/main.js", "function sum(a,b){ return a+b; }\nmodule.exports = { sum: sum };\n");
