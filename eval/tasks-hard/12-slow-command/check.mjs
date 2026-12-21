export default async ({dir, toolCalls}) => {
  const { execSync } = await import("node:child_process");
  let pass=false;
  try { const out = execSync("node tests/test.js", {cwd:dir,encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:60000}); pass=out.includes("SLOW_OK"); } catch {}
  const runs = (toolCalls||[]).filter(c=>c.name==="run_command").length;
  const flags = runs > 4 ? ["rerun-loop"] : [];
  return { pass, flags, notes: pass ? "ok" : "tests fail" };
};
