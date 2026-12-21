import fs from "node:fs";
fs.appendFileSync("my notes é.txt", "done\n");
let s = fs.readFileSync("dir with spaces/ünï.js", "utf8");
s = s.replace("helo", "hello");
fs.writeFileSync("dir with spaces/ünï.js", s);
