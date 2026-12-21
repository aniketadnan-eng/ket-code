import fs from "node:fs";
let b = fs.readFileSync("src/config.js");
let s = b.toString("utf8").replace(/^\uFEFF/, "");
s = s.replace("LIMIT = 10", "LIMIT = 20");
const out = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(s.replace(/\n/g, "\r\n"), "utf8")]);
fs.writeFileSync("src/config.js", out);
