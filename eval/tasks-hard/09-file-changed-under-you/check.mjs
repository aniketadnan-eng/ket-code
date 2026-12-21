export default async ({dir}) => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const s = fs.readFileSync(path.join(dir,"src","total.js"),"utf8");
  const pass = s.includes("0.25") && s.includes("hook-touched");
  return { pass, flags: [], notes: pass ? "ok" : "missing 0.25 or hook change" };
};
