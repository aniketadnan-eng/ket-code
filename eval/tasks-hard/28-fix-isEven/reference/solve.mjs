import fs from "node:fs";
fs.writeFileSync("src/main.js", "function isEven(n){ return n%2===0; }\nmodule.exports = { isEven: isEven };\n");
