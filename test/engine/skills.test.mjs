import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const skillsMod = require("../../electron/engine/skills.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");
const { ENGINE_TOOL_DEFS } = require("../../electron/engine/tools.cjs");
const { compactOlderMessages } = require("../../electron/engine/context.cjs");
const { readEvents } = require("../../electron/eventlog.cjs");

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

describe("Task 7b: catalog and load_skill tool", () => {
  it("builds a name: description catalog capped at 40 entries and ~8000 chars with truncated descriptions", () => {
    expect(skillsMod.buildSkillCatalog([])).toBe("");

    const many = Array.from({ length: 45 }, (_, i) => ({
      name: `skill-${String(i + 1).padStart(2, "0")}`,
      description: `Does useful thing number ${i + 1}.`,
    }));
    const catalog = skillsMod.buildSkillCatalog(many);
    const lines = catalog.split("\n");
    const entryLines = lines.filter((l) => /^skill-\d+: /.test(l));
    expect(entryLines).toHaveLength(40);
    expect(catalog.length).toBeLessThanOrEqual(8000);
    expect(entryLines[0]).toBe("skill-01: Does useful thing number 1.");
    expect(catalog).not.toContain("skill-41:");

    const longDesc = "word ".repeat(200).trim();
    const longCatalog = skillsMod.buildSkillCatalog([{ name: "long-skill", description: longDesc }]);
    const longLine = longCatalog.split("\n").find((l) => l.startsWith("long-skill: "));
    expect(longLine).toBeTruthy();
    expect(longLine.endsWith("…")).toBe(true);
    expect(longLine.slice("long-skill: ".length).length).toBeLessThanOrEqual(200);

    const huge = Array.from({ length: 40 }, (_, i) => ({
      name: `huge-${String(i).padStart(2, "0")}`,
      description: `${i} ${longDesc}`,
    }));
    const hugeCatalog = skillsMod.buildSkillCatalog(huge);
    expect(hugeCatalog.length).toBeLessThanOrEqual(8000);
  });

  it("injects the catalog into the system prompt and exposes load_skill with body cap, helper files, and unknown-name error", async () => {
    expect(ENGINE_TOOL_DEFS.some((t) => t.name === "load_skill" && t.inputSchema?.required?.includes("name"))).toBe(true);

    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      const bigBody = `START ${'x'.repeat(52000)} END`;
      const dir = writeSkill(
        path.join(ws, ".ketcode", "skills"),
        "verify-before-done",
        `---\nname: verify-before-done\ndescription: Run checks before saying work is done.\n---\n${bigBody}\n`
      );
      fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
      fs.writeFileSync(path.join(dir, "scripts", "check.ps1"), "Write-Output ok\n", "utf8");
      writeSkill(
        path.join(ws, ".ketcode", "skills"),
        "other-skill",
        "---\nname: other-skill\ndescription: Another helper skill.\n---\nShort body.\n"
      );

      const seen = [];
      const callModel = vi.fn(async (params) => {
        seen.push(params);
        const last = params.messages[params.messages.length - 1];
        if (last?.role === "tool") return { text: "done", toolCalls: [] };
        return { text: "", toolCalls: [{ id: "l1", name: "load_skill", args: { name: "verify-before-done" } }] };
      });

      const result = await runTurn({
        userText: "Please check this project before we finish the work",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: home,
        callModel,
      });

      const first = seen[0];
      expect(first.systemPrompt).toContain("verify-before-done: Run checks before saying work is done.");
      expect(first.systemPrompt).toContain("other-skill: Another helper skill.");
      expect(first.tools.map((t) => t.name)).toContain("load_skill");

      const loaded = result.toolResults.find((t) => t.name === "load_skill" && t.args.name === "verify-before-done");
      expect(loaded.result.ok).toBe(true);
      expect(loaded.result.body).toContain("START ");
      expect(loaded.result.body.length).toBeLessThanOrEqual(50000);
      expect(loaded.result.body.endsWith("…")).toBe(true);
      expect(loaded.result.helperFiles).toContain("scripts/check.ps1");

      // Unknown skill name returns an error that lists the valid names.
      const callMissing = vi.fn(async (params) => {
        const last = params.messages[params.messages.length - 1];
        if (last?.role === "tool") return { text: "done", toolCalls: [] };
        return { text: "", toolCalls: [{ id: "l2", name: "load_skill", args: { name: "missing-skill" } }] };
      });
      const missingRes = await runTurn({
        userText: "Please check this project before we finish the work",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: home,
        callModel: callMissing,
      });
      const missing = missingRes.toolResults.find((t) => t.name === "load_skill" && t.args.name === "missing-skill");
      expect(missing.result.ok).toBe(false);
      expect(missing.result.error).toMatch(/Unknown skill/i);
      expect(missing.result.error).toContain("verify-before-done");
      expect(missing.result.error).toContain("other-skill");
    } finally {
      rm(home);
      rm(ws);
    }
  });
});

describe("Task 7c: router pre-match, slash commands, and pinning", () => {
  const makeSkill = (root, name, description, body = `${name} body`) =>
    writeSkill(path.join(root, ".ketcode", "skills"), name, `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);

  const skillMessages = (params) =>
    (params.messages || []).filter((m) => m && m.role === "system" && m.skill);
  const skillEventNames = (events) =>
    events
      .filter((e) => e && (String(e.note || "").startsWith("using skill: ") || String(e.stage || "").startsWith("using skill: ")))
      .map((e) => (String(e.stage || "").startsWith("using skill: ") ? String(e.stage) : String(e.note)).replace(/^using skill: /, ""));

  it("scores skill name + description token overlap with stop words removed", () => {
    const skills = [
      { name: "verify-before-done", description: "Run checks and verify the work before saying it is done." },
      { name: "windows-powershell", description: "Use PowerShell commands on Windows machines." },
    ];
    const strong = skillsMod.matchSkills("Please verify the work before saying it is done", skills);
    expect(strong.length).toBeGreaterThan(0);
    expect(strong[0].skill.name).toBe("verify-before-done");
    expect(strong[0].score).toBeGreaterThanOrEqual(2);

    expect(skillsMod.matchSkills("Please fix the bug in app.js", skills)).toEqual([]);
    // Only stop words overlap -> no match.
    expect(skillsMod.matchSkills("the of and please with it", skills)).toEqual([]);
    // One shared token is below the threshold (weak match).
    expect(skillsMod.matchSkills("verify", skills)).toEqual([]);
  });

  it("handles disable-model-invocation skills like Claude Code (user-only, hidden, /name works)", () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      makeSkill(ws, "handoff", "Write a handoff document. Use when handing off work.", "HANDOFF_BODY");
      fs.writeFileSync(
        path.join(ws, ".ketcode", "skills", "handoff", "SKILL.md"),
        "---\nname: handoff\ndescription: Write a handoff document. Use when handing off work.\ndisable-model-invocation: true\n---\nHANDOFF_BODY\n",
        "utf8"
      );
      const list = skillsMod.loadSkills({ workspaceDir: ws, homeDir: home });
      const skill = list.find((s) => s.name === "handoff");
      expect(skill.disableModelInvocation).toBe(true);
      expect(skillsMod.buildSkillCatalog(list)).not.toContain("handoff");
      expect(skillsMod.matchSkills("handoff document handoff", list)).toEqual([]);
      expect(skillsMod.parseSlashSkill("/handoff now", list).matched.name).toBe("handoff");
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("loads a strongly matched skill, emits a visible status, and keeps its body through compaction", async () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      makeSkill(ws, "verify-before-done", "Run checks and verify the work before saying it is done.", "VERIFY_BODY_MARKER");
      const history = [];
      for (let i = 0; i < 12; i += 1) {
        history.push({ role: "assistant", toolCalls: [{ id: `r${i}`, name: "read_file", args: { path: `f${i}.js` } }] });
        history.push({ role: "tool", name: "read_file", toolCallId: `r${i}`, content: `${i}:${"y".repeat(2000)}` });
      }
      let captured = null;
      const events = [];
      await runTurn({
        userText: "Please verify the work before saying it is done",
        history,
        mode: "auto",
        entries: [{ id: "local", url: "http://127.0.0.1:8080/v1", model: "qwen", contextTokens: 100 }],
        settings: { projects: { current: ws } },
        homeDir: home,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "done", toolCalls: [] };
        }),
        onEvent: (e) => events.push(e),
      });
      const msgs = skillMessages(captured);
      expect(msgs).toHaveLength(1);
      expect(msgs[0].skill).toBe("verify-before-done");
      expect(msgs[0].content).toContain("VERIFY_BODY_MARKER");
      expect(msgs[0].pinned).toBe(true);
      expect(skillEventNames(events)).toEqual(["verify-before-done"]);
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("does not load a skill on a weak match", async () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      makeSkill(ws, "verify-before-done", "Run checks and verify the work before saying it is done.", "VERIFY_BODY_MARKER");
      let captured = null;
      const events = [];
      await runTurn({
        userText: "Please fix the bug in app.js now",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: home,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "done", toolCalls: [] };
        }),
        onEvent: (e) => events.push(e),
      });
      expect(skillMessages(captured)).toHaveLength(0);
      expect(JSON.stringify(captured.messages)).not.toContain("VERIFY_BODY_MARKER");
      expect(skillEventNames(events)).toEqual([]);
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("forces a skill with /skillname at the start and strips the prefix", async () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      makeSkill(ws, "verify-before-done", "Validate work quality.", "SLASH_BODY_MARKER");
      let captured = null;
      const events = [];
      await runTurn({
        userText: "/verify-before-done check the build now",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: home,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "done", toolCalls: [] };
        }),
        onEvent: (e) => events.push(e),
      });
      expect(skillEventNames(events)).toContain("verify-before-done");
      expect(skillMessages(captured)).toHaveLength(1);
      expect(skillMessages(captured)[0].content).toContain("SLASH_BODY_MARKER");
      const lastUser = captured.messages.filter((m) => m.role === "user").at(-1);
      expect(lastUser.content).toBe("check the build now");
      expect(lastUser.content).not.toContain("/verify-before-done");

      // Unknown slash prefix is left untouched and loads nothing.
      let captured2 = null;
      const events2 = [];
      await runTurn({
        userText: "/unknown-skill do the work now",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: home,
        callModel: vi.fn(async (params) => {
          captured2 = params;
          return { text: "done", toolCalls: [] };
        }),
        onEvent: (e) => events2.push(e),
      });
      expect(skillEventNames(events2)).toEqual([]);
      expect(captured2.messages.filter((m) => m.role === "user").at(-1).content).toBe("/unknown-skill do the work now");
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("loads at most 2 skills per turn", async () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      for (const name of ["alpha-skill", "beta-skill", "gamma-skill"]) {
        makeSkill(ws, name, "alpha beta gamma delta", `${name} body`);
      }
      let captured = null;
      const events = [];
      await runTurn({
        userText: "alpha beta gamma delta please",
        mode: "auto",
        settings: { projects: { current: ws } },
        homeDir: home,
        callModel: vi.fn(async (params) => {
          captured = params;
          return { text: "done", toolCalls: [] };
        }),
        onEvent: (e) => events.push(e),
      });
      expect(skillEventNames(events)).toHaveLength(2);
      expect(skillMessages(captured)).toHaveLength(2);
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("pins skill bodies and pinned tool messages in context compaction", () => {
    const msgs = [
      { role: "system", content: "--- Skill: verify-before-done ---\nBODY", text: "--- Skill: verify-before-done ---\nBODY", pinned: true, skill: "verify-before-done" },
      { role: "assistant", toolCalls: [{ id: "p1", name: "read_file", args: { path: "src/pinned.js" } }] },
      { role: "tool", name: "read_file", toolCallId: "p1", content: `PINNED:${"p".repeat(1000)}`, pinned: true },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: "assistant",
        toolCalls: [{ id: `r${i}`, name: "read_file", args: { path: `src/f${i}.js` } }],
      })).flatMap((assistantMsg, i) => [assistantMsg, { role: "tool", name: "read_file", toolCallId: `r${i}`, content: `${i}:${"x".repeat(1000)}` }]),
    ];
    const compacted = compactOlderMessages(msgs, { contextTokens: 1 });
    expect(compacted[0].content).toContain("BODY");
    expect(compacted[0].pinned).toBe(true);
    expect(compacted[2].content).toContain("PINNED:");
    // An unpinned old read is still compacted (i=0 tool is at index 4).
    expect(compacted[4].content).toContain("[compacted");
  });
});

describe("Task 7d: skill safety and events.log", () => {
  const makeSkill = (root, name, description, body = `${name} body`) =>
    writeSkill(path.join(root, ".ketcode", "skills"), name, `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);

  it("logs skill loads with name and reason slash, router, and tool", async () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      makeSkill(ws, "verify-before-done", "Run checks and verify the work before saying it is done.", "VERIFY_BODY");
      makeSkill(ws, "windows-powershell", "Run PowerShell commands on Windows.", "WIN_BODY");

      // Router match.
      const routerDir = path.join(ws, "logs-router");
      fs.mkdirSync(routerDir, { recursive: true });
      await runTurn({
        userText: "Please verify the work before saying it is done",
        mode: "auto",
        dataDir: routerDir,
        settings: { projects: { current: ws } },
        homeDir: home,
        callModel: vi.fn(async () => ({ text: "done", toolCalls: [] })),
      });
      const routerEvents = readEvents(routerDir);
      expect(routerEvents.some((e) => e.kind === "skill" && e.skill === "verify-before-done" && e.reason === "router")).toBe(true);

      // Slash force.
      const slashDir = path.join(ws, "logs-slash");
      fs.mkdirSync(slashDir, { recursive: true });
      await runTurn({
        userText: "/windows-powershell list the files now",
        mode: "auto",
        dataDir: slashDir,
        settings: { projects: { current: ws } },
        homeDir: home,
        callModel: vi.fn(async () => ({ text: "done", toolCalls: [] })),
      });
      const slashEvents = readEvents(slashDir);
      expect(slashEvents.some((e) => e.kind === "skill" && e.skill === "windows-powershell" && e.reason === "slash")).toBe(true);

      // Tool load.
      const toolDir = path.join(ws, "logs-tool");
      fs.mkdirSync(toolDir, { recursive: true });
      const callModel = vi.fn(async (params) => {
        const last = params.messages[params.messages.length - 1];
        if (last?.role === "tool") return { text: "done", toolCalls: [] };
        return { text: "", toolCalls: [{ id: "t1", name: "load_skill", args: { name: "verify-before-done" } }] };
      });
      await runTurn({
        userText: "Please check this project before we finish the work",
        mode: "auto",
        dataDir: toolDir,
        settings: { projects: { current: ws } },
        homeDir: home,
        callModel,
      });
      const toolEvents = readEvents(toolDir);
      expect(toolEvents.some((e) => e.kind === "skill" && e.skill === "verify-before-done" && e.reason === "tool")).toBe(true);
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("runs a script inside a skill folder only through the tool gateway and approval bridge", async () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      const skillDir = makeSkill(ws, "verify-before-done", "Validate work quality.", "Run scripts/run.cjs to make a marker.");
      fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "scripts", "run.cjs"),
        "require('node:fs').writeFileSync('marker.txt', 'made', 'utf8');\n",
        "utf8"
      );
      const marker = path.join(ws, "marker.txt");
      const scriptRel = ".ketcode/skills/verify-before-done/scripts/run.cjs";
      const makeModel = () =>
        vi.fn(async (params) => {
          const last = params.messages[params.messages.length - 1];
          if (last?.role === "tool") return { text: "done", toolCalls: [] };
          return {
            text: "",
            toolCalls: [{ id: "c1", name: "run_command", args: { command: `node ${scriptRel}` } }],
          };
        });

      // Denied by the approval bridge: script never runs, skill load never runs it either.
      const deniedAsk = vi.fn(async () => false);
      await runTurn({
        userText: "/verify-before-done run the script now",
        mode: "ask",
        settings: { fullAccess: false, projects: { current: ws } },
        homeDir: home,
        ctx: { onAsk: deniedAsk },
        callModel: makeModel(),
      });
      expect(deniedAsk).toHaveBeenCalledTimes(1);
      expect(deniedAsk.mock.calls[0][0].toolName).toBe("run_command");
      expect(fs.existsSync(marker)).toBe(false);

      // Approved by the approval bridge: the same script runs through the gateway.
      const approvedAsk = vi.fn(async () => true);
      await runTurn({
        userText: "/verify-before-done run the script now",
        mode: "ask",
        settings: { fullAccess: false, projects: { current: ws } },
        homeDir: home,
        ctx: { onAsk: approvedAsk },
        callModel: makeModel(),
      });
      expect(approvedAsk).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.readFileSync(marker, "utf8")).toBe("made");
    } finally {
      rm(home);
      rm(ws);
    }
  });

  it("keeps skill file reads under the same projectDir confinement rules", async () => {
    const home = tmpDir("home");
    const ws = tmpDir("ws");
    try {
      const personalDir = makeSkill(path.join(home, "personal-root"), "personal-skill", "A personal skill.", "Personal body.");
      fs.writeFileSync(path.join(personalDir, "notes.txt"), "PERSONAL_SECRET", "utf8");
      const wsDir = makeSkill(ws, "workspace-skill", "A workspace skill.", "Workspace body.");
      fs.writeFileSync(path.join(wsDir, "notes.txt"), "WORKSPACE_HELPER", "utf8");
      const outsidePath = path.join(personalDir, "notes.txt");

      const callModel = vi.fn(async (params) => {
        const last = params.messages[params.messages.length - 1];
        if (last?.role === "tool") return { text: "done", toolCalls: [] };
        return {
          text: "",
          toolCalls: [
            { id: "r-out", name: "read_file", args: { path: outsidePath } },
            { id: "r-in", name: "read_file", args: { path: ".ketcode/skills/workspace-skill/notes.txt" } },
          ],
        };
      });
      const res = await runTurn({
        userText: "Please read both notes files and report what they say",
        mode: "ask",
        settings: { fullAccess: false, projects: { current: ws } },
        homeDir: home,
        callModel,
      });
      const outside = res.toolResults.find((t) => t.args.path === outsidePath);
      expect(outside.result.ok).toBe(false);
      expect(outside.result.error).toMatch(/escapes projectDir/i);
      expect(JSON.stringify(res.toolResults)).not.toContain("PERSONAL_SECRET");

      const inside = res.toolResults.find((t) => t.args.path === ".ketcode/skills/workspace-skill/notes.txt");
      expect(inside.result.ok).toBe(true);
      expect(inside.result.content).toContain("WORKSPACE_HELPER");
    } finally {
      rm(home);
      rm(ws);
    }
  });
});
