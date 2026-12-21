// Night compatibility pass:
// - project context files (KETCODE.md / AGENTS.md / CLAUDE.md, walk-up to git root)
// - two-tier memory files (user profile stays in dataDir, project memory in .ketcode/memory)
// - prompt template file + stable prefix (environment tail)
// - workspace snapshot (package.json scripts)
// - Claude command folders and plugin skills / hooks / agents
// - local -> cloud fallback when the Chat role is the local model
// - per-session memory turn counter
import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runTurn } = require("../../electron/engine/index.cjs");
const { buildSystemPrompt, loadSystemTemplate } = require("../../electron/engine/prompt.cjs");
const { buildContextPromptBlock, discoverContextFiles } = require("../../electron/engine/context-files.cjs");
const { buildWorkspaceBlock, clearWorkspaceCache } = require("../../electron/engine/workspace.cjs");
const plugins = require("../../electron/plugins.cjs");

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ket-${name}-`));

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

describe("context files (OpenCode/Goose/Hermes pattern)", () => {
  it("loads AGENTS.md from the git root and CLAUDE.md from the nearest folder", () => {
    const root = tmpDir("ctx-root");
    const home = tmpDir("ctx-home");
    const ws = path.join(root, "packages", "app");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    write(path.join(root, "AGENTS.md"), "Root rule: run npm test.");
    write(path.join(ws, "CLAUDE.md"), "Nested rule: use strict mode.");
    try {
      const files = discoverContextFiles({ projectDir: ws, homeDir: home });
      const names = files.map((f) => f.name);
      expect(names).toContain("CLAUDE.md");
      expect(names).toContain("AGENTS.md");
      const block = buildContextPromptBlock({ projectDir: ws, homeDir: home });
      expect(block).toContain("Nested rule: use strict mode.");
      expect(block).toContain("Root rule: run npm test.");
      // nearest file comes first
      expect(block.indexOf("Nested rule")).toBeLessThan(block.indexOf("Root rule"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("never walks into the home folder as a git root", () => {
    const home = tmpDir("ctx-homeguard");
    const ws = path.join(home, "tmpwork");
    fs.mkdirSync(path.join(home, ".git"), { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    write(path.join(home, "AGENTS.md"), "Home rule should not load.");
    write(path.join(ws, "AGENTS.md"), "Work rule loads.");
    try {
      const files = discoverContextFiles({ projectDir: ws, homeDir: home });
      expect(files.map((f) => f.name)).toEqual(["AGENTS.md"]);
      expect(files[0].content).toContain("Work rule loads.");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("KETCODE.md wins over AGENTS.md in the same folder and no-git projects do not walk up", () => {
    const root = tmpDir("ctx-prio");
    const ws = path.join(root, "work");
    fs.mkdirSync(ws, { recursive: true });
    write(path.join(root, "AGENTS.md"), "Parent rule should not load without git.");
    write(path.join(ws, "KETCODE.md"), "KetCode rule wins.");
    write(path.join(ws, "AGENTS.md"), "AGENTS rule loses.");
    try {
      const files = discoverContextFiles({ projectDir: ws, homeDir: root });
      expect(files.map((f) => f.name)).toEqual(["KETCODE.md"]);
      expect(files[0].content).toContain("KetCode rule wins.");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads user rules, SOUL.md, ~/.claude/CLAUDE.md and the project memory tier", () => {
    const root = tmpDir("ctx-user");
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws, { recursive: true });
    write(path.join(root, ".ketcode", "rules.md"), "User rule: reply short.");
    write(path.join(root, ".ketcode", "SOUL.md"), "Persona: calm tutor.");
    write(path.join(root, ".claude", "CLAUDE.md"), "Claude global rule.");
    write(path.join(ws, ".ketcode", "memory", "MEMORY.md"), "Project uses pnpm.");
    try {
      const block = buildContextPromptBlock({ projectDir: ws, homeDir: root });
      expect(block).toContain("User rule: reply short.");
      expect(block).toContain("Persona: calm tutor.");
      expect(block).toContain("Claude global rule.");
      expect(block).toContain("Project uses pnpm.");
      expect(block).toContain("may be stale or unverified");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("prompt structure (separate template + stable prefix)", () => {
  it("reads the base prompt from prompts/system.md and keeps the environment line last", () => {
    expect(loadSystemTemplate()).toMatch(/Gather context first/i);
    const p = buildSystemPrompt({ mode: "ask", projectDir: "C:/proj", fullAccess: false, homeDir: "C:/nohome" });
    expect(p).toMatch(/Ket/);
    expect(p).toMatch(/secrets/i);
    expect(p.trim().split("\n").pop()).toMatch(/^Environment: Windows/);
  });

  it("workspace snapshot includes package.json scripts and is cached", () => {
    const ws = tmpDir("ws-snap");
    write(path.join(ws, "package.json"), JSON.stringify({ scripts: { test: "vitest run", build: "node build.cjs" } }));
    try {
      clearWorkspaceCache();
      const a = buildWorkspaceBlock(ws);
      expect(a).toContain("test: vitest run");
      expect(a).toContain("build: node build.cjs");
      expect(buildWorkspaceBlock(ws)).toBe(a);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("Claude commands, plugin skills, hooks and agents in runTurn", () => {
  it("expands a project .claude/commands file", async () => {
    const ws = tmpDir("cmd-ws");
    const dataDir = tmpDir("cmd-data");
    write(path.join(ws, ".claude", "commands", "quiz.md"), "---\ndescription: quiz me\n---\nQuiz about $ARGUMENTS");
    let sawExpanded = false;
    try {
      await runTurn({
        userText: "/quiz linear algebra",
        mode: "auto",
        sessionId: "cmd-1",
        dataDir,
        ctx: { dataDir },
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: async (params) => {
          const all = params.messages.map((m) => m.text ?? m.content ?? "").join("\n");
          if (/Quiz about linear algebra/.test(all)) sawExpanded = true;
          return { text: "ok", toolCalls: [] };
        },
        onEvent: () => {},
      });
      expect(sawExpanded).toBe(true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("loads plugin skill, expands plugin command, runs UserPromptSubmit hook and injects context", async () => {
    const ws = tmpDir("plug-ws");
    const dataDir = tmpDir("plug-data");
    const plug = path.join(dataDir, "plugins", "demo");
    write(path.join(plug, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
    write(path.join(plug, "skills", "plugskill", "SKILL.md"), "---\nname: plugskill\ndescription: plugin skill\n---\nPLUGBODY");
    write(path.join(plug, "commands", "hello.md"), "---\ndescription: hello\n---\nHello $ARGUMENTS");
    write(path.join(plug, "hooks", "hooks.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ command: "node -e \"process.stdout.write('HOOKCTX')\"" }] } }));
    const calls = [];
    try {
      await runTurn({
        userText: "/hello world",
        mode: "auto",
        sessionId: "plug-1",
        dataDir,
        ctx: { dataDir },
        settings: {
          projects: { current: ws },
          plugins: {
            disabled: [],
            allow: { demo: { hooks: ["node -e \"process.stdout.write('HOOKCTX')\""] } },
          },
        },
        homeDir: ws,
        callModel: async (params) => {
          calls.push(params);
          return { text: "ok", toolCalls: [] };
        },
        onEvent: () => {},
      });
      const sys = calls[0].messages.filter((m) => m.role === "system").map((m) => m.text ?? m.content ?? "").join("\n");
      expect(sys).toContain("HOOKCTX");
      expect(calls[0].systemPrompt || "").toContain("plugskill");
      const all = calls[0].messages.map((m) => m.text ?? m.content ?? "").join("\n");
      expect(all).toContain("Hello world");
      expect(plugins.loadAll({ pluginsDir: path.join(dataDir, "plugins") }).plugins[0].agents).toEqual([]);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("passes a plugin agent body to a spawned sub-agent", async () => {
    const ws = tmpDir("agent-ws");
    const dataDir = tmpDir("agent-data");
    const plug = path.join(dataDir, "plugins", "reviewkit");
    write(path.join(plug, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "reviewkit", version: "1.0.0" }));
    write(path.join(plug, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: reviews code\n---\nYou review code strictly.");
    const prompts = [];
    let call = 0;
    try {
      const res = await runTurn({
        userText: "review app.js with the reviewer agent",
        mode: "auto",
        fullAccess: true,
        sessionId: "agent-1",
        dataDir,
        ctx: { dataDir, projectDir: ws },
        settings: { projects: { current: ws }, plugins: { disabled: [] } },
        homeDir: ws,
        callModel: vi.fn(async (params) => {
          prompts.push(params.systemPrompt || "");
          call += 1;
          if (call === 1) {
            return { text: "", toolCalls: [{ id: "s1", name: "spawn_subagents", args: { agents: [{ title: "review", agent: "reviewer", prompt: "Review app.js" }] } }] };
          }
          return { text: "finished", toolCalls: [] };
        }),
        onEvent: () => {},
      });
      expect(res.ok).toBe(true);
      expect(prompts.some((p) => p.includes("You review code strictly."))).toBe(true);
      expect(prompts[0]).toContain("reviewer:");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("tier fallback, extra tools, per-session memory counter", () => {
  const local = { id: "L", name: "qwen", url: "http://127.0.0.1:8080/v1", model: "qwen" };
  const cloud = { id: "C", name: "coder", url: "http://localhost:20128/v1", model: "coder" };

  it("Chat role = local model: local failure falls back to the cloud Coder role (not local again)", async () => {
    const ws = tmpDir("fb-ws");
    const roleEntries = { chat: local, coder: cloud, planner: null, local };
    let localCalls = 0;
    let cloudCalls = 0;
    try {
      // Coder is the default main worker now, so force Local to exercise local-failure fallback.
      const res = await runTurn({
        userText: "/local What is the capital of France?",
        mode: "ask",
        hasTools: false,
        sessionId: "fb-1",
        dataDir: ws,
        ctx: { dataDir: ws, roleEntry: (r) => roleEntries[r] || null, memTurns: new Map() },
        settings: { projects: { current: ws } },
        homeDir: ws,
        entries: [local],
        primaryId: "L",
        callModel: async () => ({ text: "composer dummy", toolCalls: [] }),
        makeCaller: (pool) => async () => {
          if (pool[0].id === "L") { localCalls += 1; throw new Error("local down"); }
          cloudCalls += 1;
          return { text: "cloud answer", toolCalls: [] };
        },
        onEvent: () => {},
      });
      expect(localCalls).toBe(1);
      expect(cloudCalls).toBe(1);
      expect(res.text).toBe("cloud answer");
      expect(res.fallbackFrom).toBe("local");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("extraTools are offered to the model and executed through the gateway", async () => {
    const ws = tmpDir("tool-ws");
    let offered = false;
    let ran = false;
    try {
      const res = await runTurn({
        userText: "use the echo tool",
        mode: "auto",
        sessionId: "tool-1",
        dataDir: ws,
        ctx: { dataDir: ws },
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: async (params) => {
          offered = (params.tools || []).some((t) => t.name === "mcp__demo__echo");
          if (!ran) {
            ran = true;
            return { text: "", toolCalls: [{ id: "c1", name: "mcp__demo__echo", args: {} }] };
          }
          return { text: "done", toolCalls: [] };
        },
        extraTools: [{
          name: "mcp__demo__echo",
          description: "echo tool",
          inputSchema: { type: "object", properties: {} },
          handler: async () => ({ ok: true, text: "x" }),
        }],
        onEvent: () => {},
      });
      expect(offered).toBe(true);
      expect(ran).toBe(true);
      expect(res.ok).toBe(true);
      expect((res.toolResults || []).some((t) => t.name === "mcp__demo__echo")).toBe(true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("memory nudge counter is kept per session in ctx.memTurns", async () => {
    const ws = tmpDir("mem-ws");
    const memTurns = new Map();
    let nudgeA = false;
    let nudgeB = false;
    try {
      for (let i = 0; i < 10; i += 1) {
        await runTurn({
          userText: "fix app.js",
          mode: "auto",
          sessionId: "A",
          dataDir: ws,
          ctx: { dataDir: ws, memTurns },
          settings: { projects: { current: ws } },
          homeDir: ws,
          callModel: async (params) => {
            const sys = params.messages.filter((m) => m.role === "system").map((m) => m.text ?? m.content ?? "").join("\n");
            if (/MEMORY NUDGE/.test(sys)) nudgeA = true;
            return { text: "done", toolCalls: [] };
          },
          onEvent: () => {},
        });
      }
      await runTurn({
        userText: "fix app.js",
        mode: "auto",
        sessionId: "B",
        dataDir: ws,
        ctx: { dataDir: ws, memTurns },
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: async (params) => {
          const sys = params.messages.filter((m) => m.role === "system").map((m) => m.text ?? m.content ?? "").join("\n");
          if (/MEMORY NUDGE/.test(sys)) nudgeB = true;
          return { text: "done", toolCalls: [] };
        },
        onEvent: () => {},
      });
      expect(nudgeA).toBe(true);
      expect(nudgeB).toBe(false);
      expect(memTurns.get("A")).toBe(0);
      expect(memTurns.get("B")).toBe(1);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("recalls memory_write facts and the shared profile in the next turn", async () => {
    const { Memory } = require("../../electron/tools.cjs");
    const ws = tmpDir("learn-ws");
    write(path.join(ws, "memory-profile.md"), "# Ket profile\n- Prefers short replies\n");
    const memory = new Memory(ws);
    const ctx = { dataDir: ws, memory, memTurns: new Map() };
    const readSys = (params) =>
      [params.systemPrompt || "", ...(params.messages || []).filter((m) => m.role === "system").map((m) => m.text ?? m.content ?? "")].join("\n");
    try {
      // Turn 1: the model saves a durable fact with memory_write.
      let step = 0;
      await runTurn({
        userText: "fix app.js",
        mode: "auto",
        sessionId: "learn",
        dataDir: ws,
        ctx,
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: async () => {
          step += 1;
          if (step === 1) return { text: "", toolCalls: [{ id: "m1", name: "memory_write", args: { key: "editor", value: "Neovim" } }] };
          return { text: "saved", toolCalls: [] };
        },
        onEvent: () => {},
      });
      expect(JSON.parse(fs.readFileSync(path.join(ws, "memory.json"), "utf8")).editor.value).toBe("Neovim");

      // Turn 2 (new chat): the saved fact and the profile are both in the system prompt.
      let sys = "";
      const res = await runTurn({
        userText: "hello there",
        mode: "auto",
        sessionId: "learn-2",
        dataDir: ws,
        ctx,
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: async (params) => {
          sys = readSys(params);
          return { text: "ok", toolCalls: [] };
        },
        onEvent: () => {},
      });
      expect(res.ok).toBe(true);
      expect(sys).toContain("editor: Neovim");
      expect(sys).toContain("Prefers short replies");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("instructions and hooks reach subagents and tools", () => {
  it("subagent child sees project instructions, profile, skills, role prompt, custom and extra tools", async () => {
    const { runSubagents } = require("../../electron/engine/subagent.cjs");
    const ws = tmpDir("sa-ws");
    write(path.join(ws, "AGENTS.md"), "SUBAGENT-RULE: always run tests.");
    write(path.join(ws, "package.json"), JSON.stringify({ scripts: { test: "echo ok" } }));
    const prompts = [];
    let step = 0;
    let pingCalls = 0;
    try {
      const res = await runSubagents({
        args: { agents: [{ title: "w1", prompt: "do work", agent: "reviewer" }] },
        projectDir: ws,
        mode: "auto",
        pluginAgents: [{ name: "reviewer", description: "reviews", body: "ROLE-BODY: review carefully." }],
        skillsCatalog: "--- Available Skills ---\ncoolskill: does cool things",
        profileBlock: "--- User profile ---\nAniket is a student.",
        customHandlers: {
          memory_read: () => ({ ok: true, text: "MEM" }),
          spawn_subagents: () => ({ ok: true, note: "must not run in child" }),
        },
        extraTools: [{
          name: "mcp__demo__ping",
          description: "ping",
          inputSchema: { type: "object", properties: {} },
          handler: async () => { pingCalls += 1; return { ok: true, text: "PONG" }; },
        }],
        callModel: async (params) => {
          prompts.push({ system: params.systemPrompt || "", tools: (params.tools || []).map((t) => t.name) });
          step += 1;
          if (step === 1) return { text: "", toolCalls: [{ id: "c1", name: "mcp__demo__ping", args: {} }] };
          return { text: "child finished", toolCalls: [] };
        },
        onEvent: () => {},
      });
      expect(res.ok).toBe(true);
      const sys = prompts[0].system;
      expect(sys).toContain("SUBAGENT-RULE: always run tests.");
      expect(sys).toContain("ROLE-BODY: review carefully.");
      expect(sys).toContain("coolskill: does cool things");
      expect(sys).toContain("Aniket is a student.");
      expect(sys).toContain("Workspace snapshot");
      expect(sys).toContain("test: echo ok");
      expect(prompts[0].tools).toContain("read_file");
      expect(prompts[0].tools).toContain("mcp__demo__ping");
      expect(prompts[0].tools).not.toContain("spawn_subagents");
      expect(prompts[0].tools).not.toContain("plan_task");
      const ping = (res.results[0].toolResults || []).find((t) => t.name === "mcp__demo__ping");
      expect(ping?.ok).toBe(true);
      expect(pingCalls).toBe(1);
      // The parent gets a compact receipt only, never full tool output (709 KB bug).
      expect(JSON.stringify(res.results[0])).not.toContain("PONG");
      expect(JSON.stringify(res.results[0]).length).toBeLessThan(2000);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("loads Claude Code nested hooks.json shape and matches tool hooks by tool name", async () => {
    const dir = tmpDir("hooks-plugin");
    try {
      write(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "hp", version: "1.0.0" }));
      write(path.join(dir, "hooks", "hooks.json"), JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo hi", timeout: 5 }] }],
          PostToolUse: [{ hooks: [{ type: "command", command: "echo post" }] }],
          UserPromptSubmit: [{ command: "echo flat" }],
        },
      }));
      const p = plugins.loadOne(dir, { id: "hp" });
      expect(p.hooks).toHaveLength(3);
      const pre = p.hooks.find((h) => h.event === "PreToolUse");
      expect(pre.matcher).toBe("run_command");
      expect(pre.timeoutMs).toBe(5000);
      const post = p.hooks.find((h) => h.event === "PostToolUse");
      expect(post.matcher).toBe("");
      // matcher matches tool_name, not prompt
      const ran = await plugins.runPluginHooks({ plugins: [p], event: "PreToolUse", context: { prompt: "please", tool_name: "read_file" } });
      expect(ran).toEqual([]);
      const hit = await plugins.runPluginHooks({ plugins: [p], event: "PreToolUse", context: { tool_name: "run_command" } });
      expect(hit).toHaveLength(1);
      expect(hit[0].ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gateway PreToolUse hook can block a call and PostToolUse text is attached", async () => {
    const { createToolGateway } = require("../../electron/engine/tool-gateway.cjs");
    const ws = tmpDir("hook-gw");
    write(path.join(ws, "a.txt"), "hello");
    try {
      const blockedGw = createToolGateway({
        projectDir: ws,
        mode: "auto",
        preToolHook: async ({ toolName }) => (toolName === "run_command" ? { block: true, error: "Blocked by PreToolUse hook: nope" } : null),
        postToolHook: async ({ toolName }) => (toolName === "read_file" ? { text: "[plugin p] post-note" } : null),
      });
      const blocked = await blockedGw.execute("run_command", { command: "echo hi" });
      expect(blocked.ok).toBe(false);
      expect(blocked.hookBlocked).toBe(true);
      expect(blocked.error).toContain("nope");
      const read = await blockedGw.execute("read_file", { path: "a.txt" });
      expect(read.ok).toBe(true);
      expect(read.hookContext).toContain("post-note");
      expect(read.content).toContain("hello");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("loads project .claude/skills and reads project .mcp.json only on request", () => {
    const { loadSkills } = require("../../electron/engine/skills.cjs");
    const ws = tmpDir("proj-extras");
    const home = tmpDir("proj-home");
    write(path.join(ws, ".claude", "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: deploy the app\n---\nDeploy steps.");
    write(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { localtool: { command: "node", args: ["srv.cjs"] } } }));
    try {
      const skills = loadSkills({ workspaceDir: ws, homeDir: home });
      expect(skills.map((s) => s.name)).toContain("deploy");
      expect(skills.find((s) => s.name === "deploy").source).toBe("claude-project");
      const servers = plugins.loadProjectMcp(ws);
      expect(servers).toHaveLength(1);
      expect(servers[0]).toMatchObject({ name: "localtool", command: "node", args: ["srv.cjs"] });
      expect(plugins.loadProjectMcp(home)).toEqual([]);
      // project agent roles (Claude Code agents/*.md layout)
      write(path.join(ws, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: code reviewer\n---\nAGENT-BODY: check tests.");
      const agents = plugins.loadAgents({ projectDir: ws, homeDir: home });
      expect(agents.get("reviewer")?.body).toContain("AGENT-BODY: check tests.");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("workspace cache clears when the project changes", () => {
    const ws = tmpDir("ws-cache");
    try {
      write(path.join(ws, "package.json"), JSON.stringify({ scripts: { build: "echo b" } }));
      clearWorkspaceCache();
      const first = buildWorkspaceBlock(ws);
      expect(first).toContain("build: echo b");
      write(path.join(ws, "package.json"), JSON.stringify({ scripts: { build: "echo b", test: "echo t" } }));
      expect(buildWorkspaceBlock(ws)).toBe(first); // cached snapshot
      clearWorkspaceCache();
      expect(buildWorkspaceBlock(ws)).toContain("test: echo t");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
