import fs from "node:fs";
fs.writeFileSync("src/main.js", "function rev(s){ return s.split('').reverse().join(''); }\nmodule.exports = { rev: rev };\n");
