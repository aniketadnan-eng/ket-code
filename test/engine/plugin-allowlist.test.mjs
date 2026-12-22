import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const plugins = require("../../electron/plugins.cjs");
const { LOCAL_SKILLS_MAX_COUNT, LOCAL_SKILLS_CATALOG_CHARS } = require("../../electron/engine/strategy.cjs");

function mkPlugin(root, id, { skillCount = 2, hooks = null } = {}) {
  const dir = path.join(root, id);
  fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: id, version: "1.0.0" }));
  for (let i = 0; i < skillCount; i += 1) {
    const sdir = path.join(dir, "skills", `skill-${i}`);
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, "SKILL.md"), `---\nname: skill-${i}\ndescription: desc ${i}\n---\nbody ${i}`);
  }
  if (hooks) {
    fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(dir, "hooks", "hooks.json"), JSON.stringify({ hooks }));
  }
  return dir;
}

describe("plugin allowlist, skill cap, default-off hooks, and CLAUDE_PLUGIN_ROOT", () => {
  it("caps skills by default and filters by allowlist", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ket-plug-allow-"));
    try {
      mkPlugin(root, "ecc", { skillCount: 12 });
      const capped = plugins.loadAll({ pluginsDir: root, skillCap: 4 });
      expect(capped.plugins[0].skills).toHaveLength(4);
      expect(capped.plugins[0].skillsTruncated).toBe(8);

      const allowed = plugins.loadAll({ pluginsDir: root, allow: { ecc: { skills: ["skill-1", "skill-9"] } } });
      expect(allowed.plugins[0].skills.map((s) => s.name).sort()).toEqual(["skill-1", "skill-9"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps hooks OFF by default in loadAll and enables only explicitly allowed hooks", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ket-plug-hook-"));
    try {
      const pdir = mkPlugin(root, "hp", {
        hooks: {
          UserPromptSubmit: [{ command: "node -e \"console.log(process.env.CLAUDE_PLUGIN_ROOT)\"" }],
        },
      });
      const def = plugins.loadAll({ pluginsDir: root });
      expect(def.plugins[0].hooks).toHaveLength(0);
      expect(def.plugins[0].allHooks).toHaveLength(1);

      const cmd = def.plugins[0].allHooks[0].command;
      const enabled = plugins.loadAll({ pluginsDir: root, allow: { hp: { hooks: [cmd] } } });
      expect(enabled.plugins[0].hooks).toHaveLength(1);
      const out = await plugins.runPluginHooks({ plugins: enabled.plugins, event: "UserPromptSubmit", context: { prompt: "hi" } });
      expect(out[0].ok).toBe(true);
      expect(out[0].text).toBe(pdir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("exports local skill caps equal to the normal catalog", () => {
    expect(LOCAL_SKILLS_MAX_COUNT).toBe(30);
    expect(LOCAL_SKILLS_CATALOG_CHARS).toBe(4000);
  });
});
