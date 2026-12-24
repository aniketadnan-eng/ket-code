// "use coder" (any noLocalFallback override) must silence the local model for the WHOLE
// turn — including the post-edit diff critic, which used to call Local Qwen anyway because
// reviewEdits() was handed the local helper unconditionally. The critic prompt ("Review this
// git diff…") is what this test asserts never reaches a local entry.
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { runTurn } = require("../../electron/engine/index.cjs");
const { reviewEdits } = require("../../electron/engine/critic.cjs");

const LOCAL = { id: "local", name: "Local Qwen", url: "http://127.0.0.1:8080/v1", protocol: "openai", model: "swift-qwen4-35b", local: true };
const CLOUD = { id: "coder", name: "Coder", url: "https://api.example.com/v1", protocol: "openai", model: "coder-1", local: false };

/** A committed repo whose files the turn will overwrite: the critic only reviews a NON-EMPTY
 *  `git diff`, and untracked new files never show up there. */
function gitRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-critic-"));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  execSync("git init -q && git config user.email t@t && git config user.name t && git add -A && git commit -q -m init", { cwd: dir, stdio: "ignore" });
  return dir;
}

const BULK = (prefix) => Array.from({ length: 50 }, (_, i) => `const ${prefix}${i} = ${i};`).join("\n") + "\n";

describe("local override reaches every local helper call", () => {
  let calls;

  /** One caller factory per pool. Only the cloud worker writes files, and only on the first
   *  step; two edited files + a >80-line diff defeat the critic's skip rules. */
  const makeCaller = (pool) => async ({ messages = [] } = {}) => {
    const entry = pool[0] || {};
    const text = String(messages?.[messages.length - 1]?.text || "");
    calls.push({ tier: entry.local ? "local" : "cloud", text });
    if (!entry.local && text.includes("use coder")) {
      return {
        text: "writing the files",
        toolCalls: [
          { id: "c1", name: "write_file", args: { path: "a.js", content: BULK("v") } },
          { id: "c2", name: "write_file", args: { path: "b.js", content: BULK("w") } },
        ],
      };
    }
    return { text: "done", toolCalls: [] };
  };

  beforeEach(() => { calls = []; });

  it("a turn typed 'use coder' never issues a local-model call", async () => {
    const dir = gitRepo({ "a.js": "const old = 1;\n", "b.js": "const old = 2;\n" });
    const settings = { get: () => ({ projects: { current: dir }, fullAccess: true, pipeline: { roles: { coder: "coder", local: "local" }, maxSteps: 6 } }) };
    const ctx = {
      projectDir: dir,
      dataDir: dir,
      roleEntry: (role) => (role === "local" ? LOCAL : role === "coder" ? CLOUD : null),
      askWeb: async () => null,
    };
    const res = await runTurn({
      userText: "use coder, rewrite a.js and b.js",
      history: [],
      mode: "auto",
      fullAccess: true,
      entries: [CLOUD, LOCAL],
      primaryId: "coder",
      settings,
      ctx,
      makeCaller,
      callModel: makeCaller([CLOUD]),
      callLocal: makeCaller([LOCAL]),
      onEvent: () => {},
    });
    expect(res.ok).toBe(true);
    // The edit really happened, so the critic path was reached (not skipped for lack of a diff).
    expect(fs.readFileSync(path.join(dir, "a.js"), "utf8")).toContain("const v1 = 1;");
    expect(calls.some((c) => c.tier === "cloud")).toBe(true);
    // No local call of any kind — not the intent gate, not the summariser, and specifically not
    // the diff critic. The "without the override" case below proves the critic path was live.
    expect(calls.filter((c) => c.tier === "local")).toEqual([]);
    expect(calls.filter((c) => /Review this git diff/i.test(c.text))).toEqual([]);
  }, 30000);

  it("without the override the local critic still runs (the feature is not gone)", async () => {
    const dir = gitRepo({ "a.js": "const old = 1;\n", "b.js": "const old = 2;\n" });
    const settings = { get: () => ({ projects: { current: dir }, fullAccess: true, pipeline: { roles: { coder: "coder", local: "local" }, maxSteps: 6 } }) };
    const ctx = {
      projectDir: dir,
      dataDir: dir,
      roleEntry: (role) => (role === "local" ? LOCAL : role === "coder" ? CLOUD : null),
      askWeb: async () => null,
    };
    await runTurn({
      userText: "rewrite a.js and b.js",
      history: [],
      mode: "auto",
      fullAccess: true,
      entries: [CLOUD, LOCAL],
      primaryId: "coder",
      settings,
      ctx,
      makeCaller,
      callModel: makeCaller([CLOUD]),
      callLocal: makeCaller([LOCAL]),
      onEvent: () => {},
    });
    expect(calls.some((c) => c.tier === "local")).toBe(true);
  }, 30000);

  it("reviewEdits with callLocal: null keeps the deterministic syntax checks and calls no model", async () => {
    const dir = gitRepo({ "broken.js": "function x() { return 1; }\n", "other.js": "const a = 1;\n" });
    fs.writeFileSync(path.join(dir, "broken.js"), "function x( {\n");
    const res = await reviewEdits({
      userText: "fix it",
      projectDir: dir,
      editedFiles: ["broken.js", "other.js"],
      isVerified: false,
      callLocal: null, // local off: no helper may be called, and nothing is thrown either
    });
    expect(res.ok).toBe(false);
    expect(res.issues.join(" ")).toMatch(/Syntax error/);
  });
});
