import fs from "node:fs";
fs.writeFileSync("src/main.js", "function cap(s){ return s.charAt(0).toUpperCase()+s.slice(1); }\nmodule.exports = { cap: cap };\n");
