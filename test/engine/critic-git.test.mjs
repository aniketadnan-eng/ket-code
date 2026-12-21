import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { reviewEdits, getGitDiff } = require("../../electron/engine/critic.cjs");
const { readGitDiff } = require("../../electron/engine/frontier.cjs");

describe("critic/frontier git diff in a non-git folder", () => {
  it("returns no diff and prints no git noise to stdout or stderr", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ket-nogit-"));
    try {
      fs.writeFileSync(path.join(ws, "a.js"), "const x = 1;\n");
      expect(getGitDiff(ws)).toBe("");
      expect(readGitDiff(ws)).toBe("");

      const script = `
        const { reviewEdits } = require(${JSON.stringify(path.resolve("electron/engine/critic.cjs"))});
        reviewEdits({ userText: "x", projectDir: ${JSON.stringify(ws)}, editedFiles: ["a.js"], isVerified: false, callLocal: null })
          .then((r) => { process.stdout.write("RESULT:" + JSON.stringify(r)); });
      `;
      const out = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 15000 });
      expect(out.status).toBe(0);
      expect(out.stdout).toContain('RESULT:{"ok":true');
      expect(out.stdout).not.toMatch(/usage: git/i);
      expect(out.stderr).not.toMatch(/usage: git|fatal: not a git repository/i);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("still reads a real diff inside a git repo", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ket-gitdiff-"));
    try {
      const git = (...args) => spawnSync("git", args, { cwd: ws, encoding: "utf8", windowsHide: true });
      git("init", "-q");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      fs.writeFileSync(path.join(ws, "a.txt"), "one\n");
      git("add", "a.txt");
      git("commit", "-q", "-m", "seed");
      fs.writeFileSync(path.join(ws, "a.txt"), "two\n");
      const diff = getGitDiff(ws);
      expect(diff).toContain("-one");
      expect(diff).toContain("+two");
      const r = await reviewEdits({ userText: "x", projectDir: ws, editedFiles: ["a.txt"], isVerified: true, callLocal: null });
      expect(r.ok).toBe(true);
      expect(r.diff).toContain("+two");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
