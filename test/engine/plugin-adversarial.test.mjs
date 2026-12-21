import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const plugins = require("../../electron/plugins.cjs");

function mkRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ket-plug-adv-"));
}

describe("plugin edge cases", () => {
  it("loads a plugin with a bad manifest under its folder name and keeps going", () => {
    const root = mkRoot();
    try {
      const dir = path.join(root, "broken-manifest");
      fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), "{ not json");
      fs.mkdirSync(path.join(dir, "skills", "s1"), { recursive: true });
      fs.writeFileSync(path.join(dir, "skills", "s1", "SKILL.md"), "---\nname: s1\ndescription: d\n---\nbody");
      const out = plugins.loadAll({ pluginsDir: root });
      expect(out.plugins).toHaveLength(1);
      expect(out.plugins[0].name).toBe("broken-manifest");
      expect(out.plugins[0].skills.map((s) => s.name)).toEqual(["s1"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads a skill with no frontmatter using the folder name and keeps the body", () => {
    const root = mkRoot();
    try {
      const dir = path.join(root, "plain");
      fs.mkdirSync(path.join(dir, "skills", "nosyntax"), { recursive: true });
      fs.writeFileSync(path.join(dir, "skills", "nosyntax", "SKILL.md"), "# Just a heading\nSome text.");
      const out = plugins.loadAll({ pluginsDir: root });
      const sk = out.plugins[0].skills[0];
      expect(sk.name).toBe("nosyntax");
      expect(sk.description).toBe("");
      expect(sk.body).toContain("Just a heading");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("an allowlist that names nothing removes all skills, commands, agents and hooks", () => {
    const root = mkRoot();
    try {
      const dir = path.join(root, "ecc");
      fs.mkdirSync(path.join(dir, "skills", "a"), { recursive: true });
      fs.writeFileSync(path.join(dir, "skills", "a", "SKILL.md"), "---\nname: a\ndescription: d\n---\nbody");
      fs.mkdirSync(path.join(dir, "commands"), { recursive: true });
      fs.writeFileSync(path.join(dir, "commands", "c.md"), "---\ndescription: d\n---\nbody");
      fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
      fs.writeFileSync(path.join(dir, "agents", "ag.md"), "---\nname: ag\ndescription: d\n---\nbody");
      fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
      fs.writeFileSync(path.join(dir, "hooks", "hooks.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ command: "node -e \"process.stdout.write('x')\"" }] } }));
      const out = plugins.loadAll({ pluginsDir: root, allow: { ecc: { skills: [], commands: [], agents: [], hooks: [] } } });
      expect(out.plugins[0].skills).toHaveLength(0);
      expect(out.plugins[0].commands).toHaveLength(0);
      expect(out.plugins[0].agents).toHaveLength(0);
      expect(out.plugins[0].hooks).toHaveLength(0);
      expect(out.plugins[0].allHooks).toHaveLength(1); // still visible for review
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("hooks stay OFF by default (no side effect) and run only after explicit allow", async () => {
    const root = mkRoot();
    try {
      const marker = path.join(root, "ran.txt");
      const dir = path.join(root, "h");
      fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
      const cmd = `node -e "require('fs').writeFileSync('${marker.replace(/\\/g, "/")}', 'x')"`;
      fs.writeFileSync(path.join(dir, "hooks", "hooks.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ command: cmd }] } }));

      const off = plugins.loadAll({ pluginsDir: root });
      await plugins.runPluginHooks({ plugins: off.plugins, event: "UserPromptSubmit", context: { prompt: "hi" } });
      expect(fs.existsSync(marker)).toBe(false);

      const on = plugins.loadAll({ pluginsDir: root, allow: { h: { hooks: [cmd] } } });
      const res = await plugins.runPluginHooks({ plugins: on.plugins, event: "UserPromptSubmit", context: { prompt: "hi" } });
      expect(res[0].ok).toBe(true);
      expect(fs.existsSync(marker)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("a hanging hook times out quickly and reports ok:false", async () => {
    const root = mkRoot();
    try {
      const dir = path.join(root, "slow");
      fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
      const cmd = "node -e \"setTimeout(()=>{}, 10000)\"";
      fs.writeFileSync(path.join(dir, "hooks", "hooks.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ command: cmd, timeout_ms: 150 }] } }));
      const on = plugins.loadAll({ pluginsDir: root, allow: { slow: { hooks: [cmd] } } });
      const started = Date.now();
      const res = await plugins.runPluginHooks({ plugins: on.plugins, event: "UserPromptSubmit", context: { prompt: "hi" } });
      const elapsed = Date.now() - started;
      expect(res[0].ok).toBe(false);
      expect(elapsed).toBeLessThan(2500);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
