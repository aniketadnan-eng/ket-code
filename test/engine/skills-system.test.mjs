import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const skillsMod = require("../../electron/engine/skills.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");
const { Settings } = require("../../electron/settings.cjs");

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ket-skillsys-${name}-`));
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

function writeSkill(root, rel, content) {
  const dir = path.join(root, rel);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), content, "utf8");
  return dir;
}

function skillMessages(captured) {
  return (captured?.messages ?? []).filter((m) => m.role === "system" && m.skill);
}

function makeSkill(ws, name, description, body, extraFront = "") {
  return writeSkill(path.join(ws, ".ketcode", "skills"), name, `---\nname: ${name}\ndescription: ${description}\n${extraFront}---\n${body}\n`);
}

describe("Skill system: Hermes-style packs in Engine v2", () => {
  it("loads category folders, parses tags, and matches on tags", () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      writeSkill(
        path.join(home, ".ketcode", "skills"),
        path.join("software-development", "systematic-debugging"),
        [
          "---",
          "name: systematic-debugging",
          "description: Find the root cause first.",
          "metadata:",
          "  hermes:",
          "    tags: [debugging, root-cause, troubleshooting]",
          "---",
          "# Debug",
          "Body",
        ].join("\n")
      );
      const [skill] = skillsMod.loadSkills({ workspaceDir: ws, homeDir: home });
      expect(skill.name).toBe("systematic-debugging");
      expect(skill.category).toBe("software-development");
      expect(skill.tags).toEqual(["debugging", "root-cause", "troubleshooting"]);
      const matches = skillsMod.matchSkills("troubleshooting a root-cause problem", [skill]);
      expect(matches.map((m) => m.skill.name)).toEqual(["systematic-debugging"]);
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("adds the Ket tool map when a skill is injected and loaded", async () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      makeSkill(ws, "tool-skill", "Use terminal and delegate_task to debug this.", "TOOL_BODY_MARKER");
      let captured = null;
      await runTurn({
        userText: "/tool-skill debug this",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: home,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "done", toolCalls: [] };
        }),
      });
      const msgs = skillMessages(captured);
      expect(msgs).toHaveLength(1);
      expect(msgs[0].content).toContain("TOOL_BODY_MARKER");
      expect(msgs[0].content).toContain("--- Ket tool map");
      expect(msgs[0].content).toContain("terminal / shell / execute_code -> run_command");
      const loaded = skillsMod.buildSkillLoadResult({ name: "tool-skill", description: "x", body: "b", helperFiles: [] });
      expect(loaded.toolMap).toContain("delegate_task / subagent -> spawn_subagents");
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("respects skills.enabled, autoLoad, and directory settings", async () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    const custom = tmpDir("custom");
    try {
      makeSkill(ws, "debug-helper", "Debug errors and fix bugs.", "DEBUG_BODY");
      writeSkill(custom, "custom-only", "---\nname: custom-only\ndescription: Custom folder skill for testing.\n---\nCUSTOM_BODY\n");

      // enabled: false -> no skills in the catalog and no auto-load
      let captured = null;
      await runTurn({
        userText: "debug errors and fix bugs",
        mode: "auto",
        settings: { projects: { current: ws }, skills: { enabled: false } },
        homeDir: home,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "done", toolCalls: [] };
        }),
      });
      expect(skillMessages(captured)).toHaveLength(0);
      expect(captured.systemPrompt).not.toContain("Available Skills");

      // autoLoad: false -> keyword match does not load, slash still does
      await runTurn({
        userText: "debug errors and fix bugs",
        mode: "auto",
        settings: { projects: { current: ws }, skills: { autoLoad: false } },
        homeDir: home,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "done", toolCalls: [] };
        }),
      });
      expect(skillMessages(captured)).toHaveLength(0);
      expect(captured.systemPrompt).toContain("Available Skills");

      await runTurn({
        userText: "/debug-helper debug errors and fix bugs",
        mode: "auto",
        settings: { projects: { current: ws }, skills: { autoLoad: false } },
        homeDir: home,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "done", toolCalls: [] };
        }),
      });
      expect(skillMessages(captured)).toHaveLength(1);
      expect(skillMessages(captured)[0].content).toContain("DEBUG_BODY");

      // directory points at the custom folder
      await runTurn({
        userText: "/custom-only go",
        mode: "auto",
        settings: { projects: { current: ws }, skills: { directory: custom } },
        homeDir: home,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "done", toolCalls: [] };
        }),
      });
      expect(skillMessages(captured)).toHaveLength(1);
      expect(skillMessages(captured)[0].content).toContain("CUSTOM_BODY");
      expect(captured.systemPrompt).toContain("custom-only");
    } finally {
      rm(home);
      rm(ws);
      rm(custom);
    }
  });

  it("seeds bundled skills once and never overwrites a user skill", () => {
    const home = tmpDir("home");
    const skillsDir = path.join(home, ".ketcode", "skills");
    try {
      const first = skillsMod.ensureBundledSkills({ skillsDir, homeDir: home });
      expect(first.copied.length).toBeGreaterThanOrEqual(7);
      expect(first.copied).toContain("requesting-code-review");
      expect(first.copied).toContain("systematic-debugging");
      expect(first.copied).toContain("test-driven-development");

      const loaded = skillsMod.loadSkills({ workspaceDir: "", homeDir: home });
      expect(loaded.length).toBeGreaterThanOrEqual(7);
      for (const skill of loaded) {
        expect(skill.description).toBeTruthy();
        expect(skill.body.length).toBeGreaterThan(20);
      }
      expect(loaded.map((s) => s.name)).toContain("systematic-debugging");

      // User edits are kept on the next seed.
      fs.writeFileSync(path.join(skillsDir, "systematic-debugging", "SKILL.md"), "---\nname: systematic-debugging\ndescription: Mine.\n---\nMINE\n", "utf8");
      const second = skillsMod.ensureBundledSkills({ skillsDir, homeDir: home });
      expect(second.copied).toEqual([]);
      expect(second.skipped).toContain("systematic-debugging");
      expect(fs.readFileSync(path.join(skillsDir, "systematic-debugging", "SKILL.md"), "utf8")).toContain("MINE");
    } finally {
      rm(home);
    }
  });

  it("resolves a custom skills folder, expands ~, and stores skills settings with defaults", () => {
    const home = tmpDir("home");
    try {
      expect(skillsMod.resolveSkillsDir("", home)).toBe(path.join(home, ".ketcode", "skills"));
      expect(skillsMod.resolveSkillsDir("~", home)).toBe(home);
      expect(skillsMod.resolveSkillsDir("~/my-skills", home)).toBe(path.join(home, "my-skills"));
      expect(skillsMod.resolveSkillsDir("relative/dir", home)).toBe(path.resolve("relative/dir"));

      const data = tmpDir("data");
      try {
        const store = new Settings(data);
        const s = store.get();
        expect(s.skills).toEqual({ enabled: true, directory: "", autoLoad: true });
        store.set({ skills: { enabled: false, directory: "~/my-skills", autoLoad: false } });
        expect(store.get().skills).toEqual({ enabled: false, directory: "~/my-skills", autoLoad: false });
      } finally {
        rm(data);
      }
    } finally {
      rm(home);
    }
  });
});
