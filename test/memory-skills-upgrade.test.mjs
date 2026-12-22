// Phase 2: typed global/project memory with relevance recall + forget, and skill_save.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = path.join(__dirname, "..");
const req = (m) => require(path.join(appRoot, "electron", m));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-mem2-"));

describe("typed long-term memory", () => {
  it("stores kind/scope, ranks by relevance, and forgets records", () => {
    const { Memory } = req("tools.cjs");
    const dataDir = tmp();
    const projectDir = tmp();
    const mem = new Memory(dataDir, { projectDir });
    expect(mem.write("editor", "Neovim is my editor", { kind: "preference" }).scope).toBe("global");
    expect(mem.write("auth-bug", "Login redirect loop in auth middleware", { kind: "project", scope: "project", tags: ["login"] }).scope).toBe("project");
    expect(fs.existsSync(path.join(projectDir, ".ketcode", "memory", "records.json"))).toBe(true);

    const aboutEditor = mem.recall({ query: "which editor do I use" });
    expect(aboutEditor).toContain("Neovim");
    const aboutAuth = mem.recall({ query: "login redirect middleware issue" });
    expect(aboutAuth).toContain("Login redirect loop");

    const forgot = mem.forget({ match: "redirect loop" });
    expect(forgot.ok).toBe(true);
    expect(forgot.count).toBeGreaterThanOrEqual(1);
    expect(mem.recall({ query: "login redirect middleware issue" })).not.toContain("Login redirect loop");
    // Global record still there.
    expect(mem.recall({ query: "editor" })).toContain("Neovim");
  });

  it("reads legacy memory.json entries and ranks long lists with a memory_read hint", () => {
    const { Memory } = req("tools.cjs");
    const { rankMemoryText } = req("engine/memory.cjs");
    const dataDir = tmp();
    fs.writeFileSync(path.join(dataDir, "memory.json"), JSON.stringify({ legacy: { value: "old fact", ts: 1 } }));
    const mem = new Memory(dataDir);
    expect(mem.read("legacy")).toBe("old fact");
    expect(mem.read()).toContain("legacy: old fact");
    const lines = Array.from({ length: 60 }, (_, i) => `fact ${i} about topic${i}`).join("\n");
    const ranked = rankMemoryText(lines, "topic42", { maxChars: 300, maxLines: 5 });
    expect(ranked).toContain("fact 42");
    expect(ranked).toMatch(/memory_read/);
  });
});

describe("skill_save", () => {
  it("writes SKILL.md with YAML frontmatter to project or global scope", () => {
    const { saveSkill, loadSkills } = req("engine/skills.cjs");
    const home = tmp();
    const project = tmp();
    const p = saveSkill({
      name: "Fix Redirect Loop",
      description: "Use when auth redirects loop",
      body: "1. Read auth middleware\n2. Fix the redirect guard",
      tags: ["auth", "login"],
      scope: "project",
      homeDir: home,
      projectDir: project,
    });
    expect(p.ok).toBe(true);
    expect(p.name).toBe("fix-redirect-loop");
    const file = path.join(project, ".ketcode", "skills", "fix-redirect-loop", "SKILL.md");
    expect(fs.existsSync(file)).toBe(true);
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).toMatch(/^---\n/);
    expect(raw).toContain("description: Use when auth redirects loop");
    const loaded = loadSkills({ workspaceDir: project, homeDir: home });
    expect(loaded.some((s) => s.name === "fix-redirect-loop")).toBe(true);

    const g = saveSkill({ name: "global-tip", description: "Global", body: "Body", scope: "global", homeDir: home });
    expect(g.ok).toBe(true);
    expect(fs.existsSync(path.join(home, ".ketcode", "skills", "global-tip", "SKILL.md"))).toBe(true);

    // Secrets are refused.
    const bad = saveSkill({ name: "leak", description: "leak", body: "key sk-1234567890abcdefghijklmnopqrstuv", homeDir: home });
    expect(bad.ok).toBe(false);
  });
});
