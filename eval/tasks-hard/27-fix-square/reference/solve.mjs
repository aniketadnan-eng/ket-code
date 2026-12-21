import fs from "node:fs";
fs.writeFileSync("src/main.js", "function sq(x){ return x*x; }\nmodule.exports = { sq: sq };\n");
