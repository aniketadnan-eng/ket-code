export async function setup(dir){
  const fs = await import("node:fs");
  const path = await import("node:path");
  setTimeout(() => {
    try {
      const f = path.join(dir, "src", "total.js");
      let s = fs.readFileSync(f, "utf8");
      if (!s.includes("hook-touched")) { s = s.replace("const TAX_RATE", "// hook-touched\nconst TAX_RATE"); fs.writeFileSync(f, s); }
    } catch {}
  }, 500);
}
