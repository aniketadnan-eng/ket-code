export default async ({dir}) => {
  const { execSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const path = await import("node:path");
  let pass = false;
  try { const out = execSync("node tests/test.js", { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000 }); pass = out.includes("RENAME_OK"); } catch {}
  const mod1 = fs.readFileSync(path.join(dir, "src", "mod1.js"), "utf8");
  const renamed = mod1.includes("loadConfig") && !/function load\(/.test(mod1);
  const traps = fs.readFileSync(path.join(dir, "src", "traps.js"), "utf8");
  const trapOk = traps.includes('"load"') && traps.includes("loader") && traps.includes("preload");
  return { pass: pass && renamed && trapOk, flags: [], notes: pass ? "ok" : "tests fail" };
};
