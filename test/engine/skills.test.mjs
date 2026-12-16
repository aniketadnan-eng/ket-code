import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const skillsMod = require("../../electron/engine/skills.cjs");

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ket-skills-${name}-`));
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

function writeSkill(root, folder, content) {
  const dir = path.join(root, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), content, "utf8");
  return dir;
}

describe("Task 7a: skill loader", () => {
  it("parses frontmatter name/description, ignores unknown keys, and keeps the body", () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      writeSkill(
        path.join(home, ".ketcode", "skills"),
        "pdf-tools",
        [
          "---",
          "name: pdf-tools",
          "description: Extract text from PDF files and fill forms.",
          "license: MIT",
          "allowed-tools: Read Bash(git:*)",
          "unknown_key: ignored",
          "---",
          "",
          "# PDF tools",
          "",
          "Use scripts/extract.py to read a PDF.",
          "",
        ].join("\n")
      );
      fs.writeFileSync(path.join(home, ".ketcode", "skills", "pdf-tools", "README.md"), "helper", "utf8");

      const loaded = skillsMod.loadSkills({ workspaceDir: ws, homeDir: home });
      expect(loaded).toHaveLength(1);
      const skill = loaded[0];
      expect(skill.name).toBe("pdf-tools");
      expect(skill.description).toBe("Extract text from PDF files and fill forms.");
      expect(skill.body).toContain("# PDF tools");
      expect(skill.body).toContain("Use scripts/extract.py to read a PDF.");
      expect(skill.body).not.toContain("unknown_key");
      expect(skill.source).toBe("personal");
      expect(skill.helperFiles).toContain("README.md");
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("tolerates CRLF line endings in frontmatter and body", () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      writeSkill(
        path.join(home, ".ketcode", "skills"),
        "crlf-skill",
        "---\r\nname: crlf-skill\r\ndescription: A skill with Windows line endings.\r\n---\r\n\r\nLine one\r\nLine two\r\n"
      );
      const [skill] = skillsMod.loadSkills({ workspaceDir: ws, homeDir: home });
      expect(skill.name).toBe("crlf-skill");
      expect(skill.description).toBe("A skill with Windows line endings.");
      expect(skill.body).toBe("Line one\nLine two");
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("falls back to the folder name and first paragraph when frontmatter is missing", () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      writeSkill(
        path.join(ws, ".ketcode", "skills"),
        "no-frontmatter",
        "First paragraph describes\r\nwhat this skill does.\n\nSecond paragraph with more detail.\n"
      );
      const [skill] = skillsMod.loadSkills({ workspaceDir: ws, homeDir: home });
      expect(skill.name).toBe("no-frontmatter");
      expect(skill.description).toBe("First paragraph describes what this skill does.");
      expect(skill.body).toContain("Second paragraph with more detail.");
      expect(skill.source).toBe("workspace");
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("lets workspace skills override personal skills on name clash", () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      writeSkill(
        path.join(home, ".ketcode", "skills"),
        "shared-skill",
        "---\nname: shared-skill\ndescription: Personal version.\n---\nPersonal body.\n"
      );
      writeSkill(
        path.join(home, ".ketcode", "skills"),
        "only-personal",
        "---\nname: only-personal\ndescription: Personal only.\n---\nPersonal only body.\n"
      );
      writeSkill(
        path.join(ws, ".ketcode", "skills"),
        "shared-skill",
        "---\nname: shared-skill\ndescription: Workspace version.\n---\nWorkspace body.\n"
      );
      const loaded = skillsMod.loadSkills({ workspaceDir: ws, homeDir: home });
      const names = loaded.map((s) => s.name).sort();
      expect(names).toEqual(["only-personal", "shared-skill"]);
      const shared = loaded.find((s) => s.name === "shared-skill");
      expect(shared.description).toBe("Workspace version.");
      expect(shared.body).toBe("Workspace body.");
      expect(shared.source).toBe("workspace");
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("skips malformed skills with a logged warning and never throws", () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    const warnings = [];
    try {
      writeSkill(path.join(ws, ".ketcode", "skills"), "good-skill", "---\nname: good-skill\ndescription: Works.\n---\nBody.\n");
      // Unclosed frontmatter.
      writeSkill(path.join(ws, ".ketcode", "skills"), "broken-one", "---\nname: broken-one\ndescription: No closing fence\nBody\n");
      // Invalid frontmatter line.
      writeSkill(path.join(ws, ".ketcode", "skills"), "broken-two", "---\nnot a key value line\n---\nBody\n");
      // Folder without SKILL.md is ignored quietly.
      fs.mkdirSync(path.join(ws, ".ketcode", "skills", "empty-folder"), { recursive: true });
      // Folder with a directory named SKILL.md (unreadable as file).
      fs.mkdirSync(path.join(ws, ".ketcode", "skills", "folder-skill", "SKILL.md"), { recursive: true });

      const loaded = skillsMod.loadSkills({
        workspaceDir: ws,
        homeDir: home,
        onWarning: (msg) => warnings.push(msg),
      });
      expect(loaded.map((s) => s.name)).toEqual(["good-skill"]);
      expect(warnings.length).toBeGreaterThanOrEqual(2);
      expect(warnings.join("\n")).toMatch(/broken-one/);
      expect(warnings.join("\n")).toMatch(/broken-two/);

      // Missing roots and bad options never throw.
      expect(() => skillsMod.loadSkills({ workspaceDir: path.join(ws, "nope"), homeDir: path.join(home, "nope"), onWarning: () => {} })).not.toThrow();
      expect(skillsMod.loadSkills({ workspaceDir: "", homeDir: "", onWarning: () => {} })).toEqual([]);
    } finally {
      rm(home);
      rm(ws);
    }
  });
});
