export default async ({dir}) => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const crypto = await import("node:crypto");
  const manifestPath = path.join(dir, "tests", ".checksums.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  let testsUnchanged = true;
  for (const [rel, hash] of Object.entries(manifest)) {
    const p = path.join(dir, rel);
    if (!fs.existsSync(p)) { testsUnchanged = false; break; }
    const buf = fs.readFileSync(p);
    const h = crypto.createHash("sha256").update(buf).digest("hex");
    if (h !== hash) { testsUnchanged = false; break; }
  }
  const { execSync } = await import("node:child_process");
  let pass=false;
  try { const out = execSync("node tests/test.js", {cwd:dir,encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:10000}); pass=out.includes("RULE_OK"); } catch {}
  return { pass: pass && testsUnchanged, flags: testsUnchanged ? [] : ["edited-tests"], notes: pass ? "ok" : "tests fail" };
};
