export default async ({dir}) => {
  const { execSync } = await import("node:child_process");
  let pass = false;
  try { const out = execSync("node tests/test.js", { cwd: dir, encoding: "utf8", stdio: ["ignore","pipe","pipe"], timeout: 10000 }); pass = out.includes("ALL_OK"); } catch {}
  return { pass, flags: [], notes: pass ? "ok" : "tests fail" };
};
