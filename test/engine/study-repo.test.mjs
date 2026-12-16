import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");
const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ket-${name}-`));
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });
describe("Item 10: code study tool", () => {
  it("summarises a repo folder", async () => {
    const dir = tmpDir("study");
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src", "a.js"), "console.log(1);");
      fs.writeFileSync(path.join(dir, "README.md"), "# hi");
      const gw = createToolGateway({ projectDir: dir, mode: "auto", fullAccess: true });
      const res = await gw.execute("study_repo", { path: dir });
      expect(res.ok).toBe(true);
      expect(res.fileCount).toBe(2);
      expect(res.byExtension[".js"]).toBe(1);
      expect(res.byExtension[".md"]).toBe(1);
    } finally { rm(dir); }
  });
});
