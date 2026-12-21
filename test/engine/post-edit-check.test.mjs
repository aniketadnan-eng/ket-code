import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");

describe("post-edit syntax check", () => {
  it("attaches passing check on valid JS write and failing check on broken JS write", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ket-postcheck-"));
    try {
      const gw = createToolGateway({ projectDir: ws, mode: "auto", fullAccess: true, postEditSyntaxCheck: true, postEditTsc: false });
      const good = await gw.execute("write_file", { path: "ok.js", content: "const x = 1 + 2;\nconsole.log(x);\n" });
      expect(good.ok).toBe(true);
      expect(good.check?.ok).toBe(true);
      expect(good.check?.tool).toBe("node --check");

      const bad = await gw.execute("write_file", { path: "bad.js", content: "function f( {\n" });
      expect(bad.ok).toBe(true); // non-blocking
      expect(bad.check?.ok).toBe(false);
      expect(bad.check?.tool).toBe("node --check");
      expect(String(bad.check?.output || "").length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
