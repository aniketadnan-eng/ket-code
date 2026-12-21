import fs from "node:fs";
fs.writeFileSync("src/store.js", "const fs = require(\"node:fs\");\nfunction save(data){ fs.writeFileSync(\"out.txt\", data); }\nmodule.exports = { save };\n");
