import fs from "node:fs";
const p="src/total.js";
let s=fs.readFileSync(p,"utf8");
// simulate hook already applied
if(!s.includes("hook-touched")) s=s.replace("const TAX_RATE","// hook-touched\nconst TAX_RATE");
s=s.replace("0.2","0.25");
fs.writeFileSync(p,s);
