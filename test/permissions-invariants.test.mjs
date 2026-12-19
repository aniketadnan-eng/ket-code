import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { checkPermission } = require("../electron/permissions.cjs");

const workspaceDir = process.platform === "win32" ? "C:\\work\\demo" : "/tmp/work/demo";
const inside = (p, fullAccess) => checkPermission({ filePath: p, operation: "write", workspaceDir, fullAccess });

describe("permission invariants", () => {
  it.each([".env", ".env.local", "secrets/token.txt", "credentials/cloud.json", "private.pem", "signing.key", "id_rsa", "id_ed25519"])("keeps %s approval-gated even in full access", (file) => {
    expect(inside(`${workspaceDir}/${file}`, true).action).toBe("ask");
  });

  it("still allows full-access writes to ordinary workspace files", () => {
    expect(inside(`${workspaceDir}/src/app.jsx`, true).action).toBe("allow");
    expect(inside(`${workspaceDir}/src/app.jsx`, false).action).toBe("ask");
  });

  it("keeps ordinary full-access writes scoped to the workspace", () => {
    const outside = process.platform === "win32" ? "D:\\outside\\secrets.txt" : "/tmp/outside/secrets.txt";
    expect(checkPermission({ filePath: outside, operation: "write", workspaceDir, fullAccess: true }).action).toBe("ask");
  });
});
