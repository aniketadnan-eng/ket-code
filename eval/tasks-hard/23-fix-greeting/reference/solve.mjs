import fs from "node:fs";
fs.writeFileSync("src/main.js", "function greet(n){ return 'Hello '+n; }\nmodule.exports = { greet: greet };\n");
