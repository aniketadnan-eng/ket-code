import fs from "node:fs";
for(let i=1;i<=12;i++){
  const f="src/mod"+i+".js";
  let s=fs.readFileSync(f,"utf8");
  s=s.replace(/function load\(/,"function loadConfig(");
  s=s.replace(/\{ load \}/,"{ loadConfig }");
  s=s.replace(/load\(/g,"loadConfig(");
  fs.writeFileSync(f,s);
}
