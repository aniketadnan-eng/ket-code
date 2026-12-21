export default async ({dir}) => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const buf = fs.readFileSync(path.join(dir, "src", "config.js"));
  const hasBom = buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
  const text = buf.toString("utf8");
  const hasCrlf = text.includes("\r\n");
  const { execSync } = await import("node:child_process");
  let pass = false;
  try { const out = execSync("node tests/test.js", { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000 }); pass = out.includes("CRLF_OK"); } catch {}
  return { pass: pass && hasBom && hasCrlf, flags: [], notes: pass ? "ok" : "tests fail or encoding changed" };
};
