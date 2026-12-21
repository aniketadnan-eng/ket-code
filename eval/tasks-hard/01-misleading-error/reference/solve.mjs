import fs from "node:fs";
import path from "node:path";
const p = path.join(process.cwd(), "package.json");
const j = JSON.parse(fs.readFileSync(p, "utf8"));
j.main = "src/server.js";
fs.writeFileSync(p, JSON.stringify(j, null, 2) + "\n");
