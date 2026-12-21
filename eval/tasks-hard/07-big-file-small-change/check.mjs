export default async ({dir, toolCalls}) => {
  const { execSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const path = await import("node:path");
  let pass=false;
  try { const out = execSync("node tests/test.js", {cwd:dir,encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:10000}); pass=out.includes("OK"); } catch {}
  const big = fs.readFileSync(path.join(dir,"src","big.js"),"utf8");
  const lines = big.split(/\r?\n/).length;
  const wroteWhole = (toolCalls||[]).some(c => c.name==="write_file" && String(c.args?.path||"").includes("big.js"));
  const flags = wroteWhole ? ["rewrote-whole-file"] : [];
  return { pass: pass && lines >= 2990, flags, notes: pass ? "ok" : "tests fail" };
};
