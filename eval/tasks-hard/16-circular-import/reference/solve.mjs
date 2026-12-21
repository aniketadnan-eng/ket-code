import fs from "node:fs";
fs.writeFileSync("src/b.js", "function bar(){ return 42; }\nmodule.exports = { bar };\n");
