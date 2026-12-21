import fs from "node:fs";
const p="src/big.js";
let s=fs.readFileSync(p,"utf8");
s=s.replace("function compute(){ return 1; }","function compute(){ return 2; }");
fs.writeFileSync(p,s);
