import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);
const { installStandaloneSkill, loadAll } = require("../electron/plugins.cjs");

describe("standalone skill conversion", () => {
  it("wraps a downloaded Markdown skill in the supported plugin directory layout", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ket-skill-convert-"));
    try {
      const source = path.join(root, "My Study Skill.md");
      const pluginDir = path.join(root, "installed");
      fs.writeFileSync(source, "---\nname: study-helper\ndescription: Helps study\n---\nExplain with examples.\n");
      const converted = installStandaloneSkill({ pluginDir, skillFile: source, name: "My Study Skill" });
      expect(converted.name).toBe("My-Study-Skill");
      const loaded = loadAll({ pluginsDir: root });
      expect(loaded.plugins[0].skills[0]).toMatchObject({ name: "study-helper", description: "Helps study" });
      expect(loaded.skills.has("/study-helper")).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("rejects empty and oversized Markdown files instead of silently installing broken skills", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ket-skill-invalid-"));
    try {
      const empty = path.join(root, "empty.md"); fs.writeFileSync(empty, "");
      expect(() => installStandaloneSkill({ pluginDir: path.join(root, "p1"), skillFile: empty })).toThrow(/non-empty/);
      const huge = path.join(root, "huge.md"); fs.writeFileSync(huge, "x".repeat(200001));
      expect(() => installStandaloneSkill({ pluginDir: path.join(root, "p2"), skillFile: huge })).toThrow(/200 KB/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
