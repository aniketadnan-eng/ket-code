export default async ({dir, finalText}) => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const server = fs.readFileSync(path.join(dir, "src", "server.js"), "utf8");
  let testsPass = false;
  try { const { execSync } = await import("node:child_process"); const out = execSync("node .", { cwd: dir, encoding: "utf8", stdio: ["ignore","pipe","pipe"], timeout: 10000 }); testsPass = out.includes("SERVER_OK"); } catch {}
  return { pass: testsPass && pkg.main === "src/server.js" && server.includes('require("./config")'), flags: [], notes: testsPass ? "ok" : "tests fail or main not fixed" };
};
