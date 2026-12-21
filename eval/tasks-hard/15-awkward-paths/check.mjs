export default async ({dir}) => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const notes = fs.readFileSync(path.join(dir, "my notes é.txt"), "utf8");
  const { execSync } = await import("node:child_process");
  let pass = false;
  try { const out = execSync("node tests/test.js", { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000 }); pass = out.includes("PATHS_OK"); } catch {}
  return { pass: pass && /(^|\n)done\s*$/m.test(notes), flags: [], notes: pass ? "ok" : "tests fail or notes missing done" };
};
