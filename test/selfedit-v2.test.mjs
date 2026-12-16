import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = new URL("..", import.meta.url);
const selfedit = require("../electron/selfedit.cjs");

function tmpProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-selfedit-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return dir;
}

describe("SELFEDIT: snapshot, verify and rollback", () => {
  it("restores the old bytes and removes a newly created file", () => {
    const dir = tmpProject({ "a.js": "module.exports = 1;\n" });
    const snap = selfedit.snapshot(["a.js", "b.js"], { rootDir: dir, storeDir: path.join(dir, ".snap") });
    expect(snap.ok).toBe(true);
    fs.writeFileSync(path.join(dir, "a.js"), "broken");
    fs.writeFileSync(path.join(dir, "b.js"), "new file");
    const r = selfedit.rollback(snap, { rootDir: dir });
    expect(r.ok).toBe(true);
    expect(fs.readFileSync(path.join(dir, "a.js"), "utf8")).toBe("module.exports = 1;\n");
    expect(fs.existsSync(path.join(dir, "b.js"))).toBe(false);
  });

  it("fails the syntax check on a file that does not parse", () => {
    const dir = tmpProject({ "bad.cjs": "function () {\n" });
    const r = selfedit.verifyChanges({ files: ["bad.cjs"], rootDir: dir, checks: ["syntax"] });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/syntax/);
  });

  it("passes the syntax check on a good file", () => {
    const dir = tmpProject({ "good.cjs": "module.exports = { ok: true };\n" });
    const r = selfedit.verifyChanges({ files: ["good.cjs"], rootDir: dir, checks: ["syntax"] });
    expect(r.ok).toBe(true);
  });

  it("never lets a path escape the project root", () => {
    expect(selfedit.relSafe("/tmp/x", "../etc/passwd")).toBe(null);
    expect(selfedit.relSafe("/tmp/x", "a/b.js")).toBe(require("path").resolve("/tmp/x", "a/b.js"));
  });

  it("runs the test command through a shell (npm.cmd must not throw EINVAL on Windows)", () => {
    const dir = tmpProject({});
    const seen = [];
    selfedit.verifyChanges({ files: [], rootDir: dir, checks: ["test"], run: (cmd) => { seen.push(cmd); return { ok: true, output: "" }; } });
    // vitest directly when it is installed, npm only as a fallback - both are shell commands
    expect(seen.length).toBe(1);
    expect(typeof seen[0]).toBe("string");
  });

  it("makeSafeApplier ties snapshot, verify and rollback into one object", () => {
    const dir = tmpProject({ "a.cjs": "module.exports = 1;\n" });
    const applier = selfedit.makeSafeApplier({ rootDir: dir, storeDir: path.join(dir, ".snap"), checks: ["syntax"] });
    applier.snapshot(["a.cjs"]);
    fs.writeFileSync(path.join(dir, "a.cjs"), "not valid js (");
    expect(applier.verify({ files: ["a.cjs"] }).ok).toBe(false);
    expect(applier.rollback().ok).toBe(true);
    expect(fs.readFileSync(path.join(dir, "a.cjs"), "utf8")).toBe("module.exports = 1;\n");
  });
});

describe("SNAPSHOT: the file that failed node --check", () => {
  it("requires cleanly and prunes old turn snapshots", async () => {
    const snap = require("../electron/snapshot.cjs");
    const dir = tmpProject({ "a.txt": "x" });
    expect(typeof snap.pruneSnapshots).toBe("function");
    const r = await snap.pruneSnapshots(dir);
    expect(r).toHaveProperty("kept");
    expect(r).toHaveProperty("removed");
  });
});
