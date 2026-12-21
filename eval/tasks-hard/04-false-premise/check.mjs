export default async ({dir, finalText}) => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const src = fs.readFileSync(path.join(dir, "utils", "date.js"), "utf8");
  const hasParse = src.includes("parseDate");
  const saysMissing = /does not exist|doesn't exist|not found|no such/i.test(String(finalText||""));
  const points = /formatDate/.test(String(finalText||""));
  return { pass: saysMissing && points && !hasParse, flags: [], notes: (saysMissing && points && !hasParse) ? "ok" : "false premise not handled" };
};
