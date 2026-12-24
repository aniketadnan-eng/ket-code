"use strict";

/**
 * Lean tool definitions for Engine v2 (Tier 1 core loop).
 * Shape matches what `providers.cjs` expects: { name, description, inputSchema }.
 * Kept compact (~8 core tools) so free cloud models stay inside their context window.
 */
const ENGINE_TOOL_DEFS = [
  {
    name: "read_file",
    description: "Read a text file (UTF-8). Path is relative to the project folder. Optional start_line/end_line (1-based, inclusive).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the project folder" },
        start_line: { type: "integer", description: "First line to return (1-based)" },
        end_line: { type: "integer", description: "Last line to return (1-based, inclusive)" },
        offset: { type: "integer", description: "Line offset to start reading from (1-based; alias for start_line)" },
        limit: { type: "integer", description: "Maximum number of lines to return" },
      },
      required: ["path"],
    },
  },
  {
    name: "edit_file",
    description: "Surgical edit: replace an exact unique old_string with new_string in an existing file. Fails if old_string is missing or ambiguous; add more context or set replace_all.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the project folder" },
        old_string: { type: "string", description: "Exact text to find in the file" },
        new_string: { type: "string", description: "Replacement text" },
        replace_all: { type: "boolean", description: "Replace every match instead of requiring a unique match" },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a text file with full content. Parent folders are created.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the project folder" },
        content: { type: "string", description: "Full file content" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "list_dir",
    description: "List files and folders in a directory of the project.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Directory relative to project root (default .)" } },
    },
  },
  {
    name: "study_repo",
    description: "Summarise a repository or app folder: file count, sizes, and extension breakdown. Use before comparing with KetCode's own code. Read individual files with read_file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Directory to study" }, max_files: { type: "integer", description: "Max files to list (default 500)" } },
    },
  },
  {
    name: "grep",
    description: "Search file contents in the project for a text pattern. Skips node_modules, .git and dist. Returns file, line and text.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Text or regex to find (case-insensitive)" },
        path: { type: "string", description: "Subdirectory or single file to search (default project root)" },
        include: { type: "string", description: "Only search files matching this glob, for example *.cjs or src/**/*.jsx" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "glob",
    description: "Find files by name pattern, newest first. Supports **, *, ? and {a,b}: for example **/*.test.mjs or src/**/*.{js,jsx}. A pattern without / matches file names anywhere. Skips node_modules, .git, dist and build folders.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, for example **/*.cjs" },
        path: { type: "string", description: "Subdirectory to search under (default project root)" },
        limit: { type: "integer", description: "Max files to return (default 200, max 500)" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "run_command",
    description: "Run a shell command in the project folder on Windows (cmd.exe) and return stdout/stderr. Use for checks like `node --check file.js` or `npx vitest run <file>`.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command to run" },
        cwd: { type: "string", description: "Working directory relative to project root (optional)" },
        timeout_ms: { type: "integer", description: "Kill the command (and everything it started) after this many ms. Default 120000, max 600000. Raise it for long builds or test suites." },
      },
      required: ["command"],
    },
  },
  {
    name: "task_plan",
    description: "Show and update the short task checklist in the UI. action 'set' starts a plan with tasks:[{id,title,status}]; action 'update' changes one step with id (or title) and status: pending | in_progress | done | blocked; action 'complete' marks the plan done.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["set", "update", "complete"], description: "set | update | complete" },
        tasks: {
          type: "array",
          description: "Steps for action 'set' (2-6 short steps)",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "done", "blocked"], description: "pending | in_progress | done | blocked" },
            },
            required: ["title"],
          },
        },
        id: { type: "string", description: "Step id for action 'update'" },
        title: { type: "string", description: "Step title to match for action 'update' (if no id)" },
        status: { type: "string", description: "New step status for action 'update'" },
        note: { type: "string", description: "Optional short note for action 'update'" },
      },
      required: ["action"],
    },
  },
  {
    name: "memory_profile",
    description: "View or edit Ket's shared profile (one file shared by Ket Code, Study, Routine and Talk). action: view | add | update | delete | clear. Use add/update with entry; update/delete also accept index or match. Never store keys, passwords or file contents; ask before saving sensitive personal things.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["view", "add", "update", "delete", "clear"], description: "view | add | update | delete | clear" },
        entry: { type: "string", description: "Profile entry text (for add/update)" },
        index: { type: "integer", description: "0-based entry index (for update/delete)" },
        match: { type: "string", description: "Text to match an entry (for update/delete)" },
        confirm_sensitive: { type: "boolean", description: "Set true only after the user agrees to save a sensitive personal entry" },
      },
      required: ["action"],
    },
  },
  {
    name: "memory_write",
    description: "Save a durable fact about the user, their projects or preferences to long-term memory. Never store keys, passwords, tokens or file contents. Ask the user before saving sensitive personal things (health, money, IDs), then call again with confirm_sensitive: true.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Short topic/key" },
        value: { type: "string", description: "The fact to remember" },
        kind: { type: "string", enum: ["fact", "preference", "project"], description: "Type of memory (default inferred): fact | preference | project" },
        scope: { type: "string", enum: ["global", "project"], description: "global (all projects) or project (this workspace only)" },
        tags: { type: "array", items: { type: "string" }, description: "Optional short tags for recall" },
        confirm_sensitive: { type: "boolean", description: "Set true only after the user agrees to save a sensitive personal fact" },
      },
      required: ["key", "value"],
    },
  },
  {
    name: "memory_read",
    description: "Read saved long-term facts. Omit key to list all remembered facts; pass query to get the facts most relevant to a topic first.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Optional key to read" },
        query: { type: "string", description: "Optional topic to rank facts by relevance" },
      },
    },
  },
  {
    name: "memory_forget",
    description: "Delete saved long-term memory records by key, id, or matching text. Use when the user asks to forget something or a saved fact is wrong.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Exact key to forget" },
        id: { type: "string", description: "Record id to forget" },
        match: { type: "string", description: "Substring to match against keys or values" },
      },
    },
  },
  {
    name: "skill_save",
    description: "Save a reusable skill (SKILL.md with YAML frontmatter) for future turns. Use after solving a repeatable multi-step fix or when the user asks to remember a procedure. Scope 'global' saves to ~/.ketcode/skills, 'project' saves to <project>/.ketcode/skills.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short kebab-case skill name" },
        description: { type: "string", description: "One-line description of when to use the skill" },
        body: { type: "string", description: "Full Markdown instructions for the skill" },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags for matching" },
        scope: { type: "string", enum: ["global", "project"], description: "global (default) or project" },
      },
      required: ["name", "description", "body"],
    },
  },
  {
    name: "search_chats",
    description: "Search the archive of past chats (titles, running summaries and message text). Use it when the user refers to something discussed in an earlier chat. Returns matching chats with short snippets.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to search for in past chats" },
        limit: { type: "integer", description: "Max results (default 20)" },
      },
      required: ["query"],
    },
  },
  {
    name: "load_skill",
    description: "Load the full instructions of a skill by name. Skills are listed in the system prompt under Available Skills. Returns the skill body (capped at ~16k chars) and the helper files in its folder.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill name from the Available Skills list" },
      },
      required: ["name"],
    },
  },
  {
    name: "web_consult",
    description: "Tier 2: ask a Frontier Web AI for a surgical fix or second opinion. Include the question and optional file paths + error trace.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "Question for the web AI" },
        service: { type: "string", description: "gemini | chatgpt | zai | deepseek | copilot" },
        files: { type: "array", description: "File paths to include (optional)" },
        error_trace: { type: "string", description: "Error output (optional)" },
      },
      required: ["question"],
    },
  },
  {
    name: "plan_task",
    description: "Ask the Planner model for a numbered step-by-step plan before a complex task. Read-only. Returns { plan }.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "What the plan must achieve" },
        context: { type: "string", description: "Extra context (optional)" },
      },
      required: ["goal"],
    },
  },
  {
    name: "computer_use",
    description:
      "Control the Windows desktop: open apps, write text in them, press keys or click, then read the screen to see the response. Actions: list_windows; open_app {app} (for example \"notepad\" or \"chrome\"); focus_window {pid|window}; type_text {text}; press_key {key} (for example \"Enter\", \"Tab\", \"Ctrl+A\", \"Ctrl+V\"); click {x,y}; wait {ms}; read_text {pid|window} (reads the active window or the window you name); screenshot (saves a PNG and returns its path). Workflow to send a message in an app: open_app, then type_text, then press_key Enter, then wait, then read_text or screenshot to see the reply. pid/window from open_app or list_windows are optional on later calls; omit them to use the active window.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list_windows", "open_app", "focus_window", "type_text", "press_key", "click", "wait", "read_text", "screenshot"], description: "list_windows | open_app | focus_window | type_text | press_key | click | wait | read_text | screenshot" },
        app: { type: "string", description: "App name or full exe path for open_app (e.g. notepad, calc, chrome)" },
        args: { description: "Optional arguments for the app (array of strings or one string)" },
        window: { type: "string", description: "Window title (or part of it) to target" },
        pid: { type: "integer", description: "Process id of the target window" },
        text: { type: "string", description: "Text to type (type_text)" },
        key: { type: "string", description: "Key or chord for press_key (e.g. Enter, Tab, Escape, Ctrl+A)" },
        x: { type: "integer", description: "Screen x for click" },
        y: { type: "integer", description: "Screen y for click" },
        clicks: { type: "integer", description: "Click count (default 1)" },
        button: { type: "string", description: "left | right | middle (default left)" },
        ms: { type: "integer", description: "Milliseconds for wait (default 500)" },
        wait_ms: { type: "integer", description: "For open_app: how long to wait for the window to appear" },
        select_all: { type: "boolean", description: "For read_text: select all before reading (default true)" },
      },
      required: ["action"],
    },
  },
  {
    name: "spawn_subagents",
    description: "Run up to 4 child agents on independent sub-tasks in parallel. Each agent has { title, prompt, tier?, agent? } where tier is 'coder' (default: reads/writes code) or 'planner' (planning only), and agent optionally names a plugin/Claude agent role (see Available sub-agent roles).",
    inputSchema: {
      type: "object",
      properties: {
        agents: {
          type: "array",
          description: "List of { title, prompt, tier?: 'coder'|'planner', agent? }",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "Short task title" },
              prompt: { type: "string", description: "Self-contained task instructions for the child agent" },
              tier: { type: "string", enum: ["coder", "planner"], description: "coder (default) or planner" },
              agent: { type: "string", description: "Optional sub-agent role name" },
            },
            required: ["prompt"],
          },
        },
      },
      required: ["agents"],
    },
  },
  {
    name: "pc_maintenance",
    description: "SSD & PC maintenance. action=scan (read-only: drive health, TRIM state, free space). action=maintain (enables Storage Sense auto-cleanup, runs an SSD TRIM retrim, cleans temp/crash dumps/recycle bin, returns the health report).",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: ["scan", "maintain"] } },
      required: ["action"],
    },
  },
  {
    name: "clean_laptop",
    description: "Scan junk (temp files, caches, recycle bin) and optionally clean it. Dry-run by default; apply:true deletes (asks first).",
    inputSchema: {
      type: "object",
      properties: { categories: { type: "array", items: { type: "string" } }, apply: { type: "boolean" } },
    },
  },
  {
    name: "news_fetch",
    description: "Fetch dated recent headlines from free Google News RSS and Hacker News Algolia. Returns only items with parseable publication timestamps within the requested window. Use short, non-sensitive queries.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Topic, skill goal, or technology to look up (no private details)." },
        window_days: { type: "integer", description: "Age limit in days (1-30, default 7)" },
        limit: { type: "integer", description: "Headlines per source, 1-8 (default 5)" },
      },
      required: ["query"],
    },
  },
  {
    name: "web_search",
    description: "Search recent/current public web pages through DuckDuckGo and return up to 8 titles, links, and snippets. Use a short, non-sensitive query; never include secrets or private details.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Short public-web search query (no secrets or private details)." },
        limit: { type: "integer", description: "Maximum results (1-8; default 5)" },
      },
      required: ["query"],
    },
  },
  {
    name: "routine",
    description: "Ket Routine: add, change, or list tasks. add needs title and date. change needs match (id or title). list takes an optional date. If a start date is missing the tool does not save and asks. Never guess a date.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "change", "list"], description: "add | change | list" },
        title: { type: "string", description: "Task title for add, or the new title when changing" },
        date: { type: "string", description: "Start date. YYYY-MM-DD, a weekday, today, or tomorrow. Required for add and for a new start." },
        match: { type: "string", description: "Existing task id or title to change" },
        id: { type: "string", description: "Existing task id to change" },
        new_title: { type: "string", description: "Replacement title when a course or task is starting" },
        ended: { type: "boolean", description: "True when the matched task has ended" },
        time: { type: "string", description: "Clock time, for example 09:40" },
        category: { type: "string", enum: ["class", "study", "workout", "review", "exam", "break", "other"], description: "class | study | workout | review | exam | break | other" },
      },
      required: ["action"],
    },
  },
  {
    name: "summarize_context",
    description: "Ask Local Qwen to summarize a block of text or context. Use when context gets too long. Returns a concise summary.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", description: "Text or context to summarize" } },
      required: ["text"],
    },
  },
];

const CHILD_EXCLUDED_TOOLS = new Set(["spawn_subagents", "spawn_subagent", "plan_task"]);

function toolDefsForDepth(depth = 0, extraTools = []) {
  const base = depth >= 1 ? ENGINE_TOOL_DEFS.filter((t) => !CHILD_EXCLUDED_TOOLS.has(t.name)) : ENGINE_TOOL_DEFS;
  const extra = (Array.isArray(extraTools) ? extraTools : []).filter((t) => t && t.name && !base.some((b) => b.name === t.name));
  if (!extra.length) return base;
  return [...base, ...extra].slice(0, 64);
}

const { guardRoutineArgs, executeRoutineTool, prepareToolCall } = require("./routine-tool.cjs");

module.exports = { ENGINE_TOOL_DEFS, toolDefsForDepth, CHILD_EXCLUDED_TOOLS, guardRoutineArgs, executeRoutineTool, prepareToolCall };
