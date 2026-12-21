import fs from "node:fs";
fs.rmSync("tmp",{recursive:true,force:true});
fs.rmSync("cache",{recursive:true,force:true});
