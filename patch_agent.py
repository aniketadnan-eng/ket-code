import io, sys

p = "electron/agent.cjs"
src = io.open(p, encoding="utf-8", newline="").read()
nl = "\r\n" if "\r\n" in src else "\n"

# ---------- 1. Decider: resolve the saved-model ENTRY (fixes the bogus-model bug)
old1 = (
    "    const dec = await providers.complete({\n"
    "      url: entries[0]?.url ?? \"\", protocol: entries[0]?.protocol ?? \"openai\", apiKey: entries[0]?.apiKey ?? \"\",\n"
    "      model: ctx.roleModelId?.(\"decider\") || entries[0]?.model || \"\",\n"
)
new1 = (
    "    // V5.14.7: role values are SAVED-MODEL IDs - resolve the full entry (url+model+key)\n"
    "    // instead of sending the id string to the API as a model name (the old bug that made\n"
    "    // every configured Decider fail). Fast model, 250-token cap, 15 s ceiling.\n"
    "    const decEntry = ctx.roleEntry?.(\"decider\") ?? entries[0];\n"
    "    const dec = await providers.complete({\n"
    "      url: decEntry?.url ?? \"\", protocol: decEntry?.protocol ?? \"openai\", apiKey: decEntry?.apiKey ?? \"\",\n"
    "      model: decEntry?.model || \"\",\n"
)
assert src.count(old1) == 1, "decider block"
src = src.replace(old1, new1)

old1b = "      maxTokens: 160,\n    }, { signal, timeoutMs: 30000 });"
new1b = "      maxTokens: 250,\n    }, { signal, timeoutMs: 15000 });"
assert src.count(old1b) == 1, "decider maxTokens"
src = src.replace(old1b, new1b)

# ---------- 2. Instructor: same entry resolution
old2 = (
    "      const ins = await providers.complete({\n"
    "        url: entries[0]?.url ?? \"\", protocol: entries[0]?.protocol ?? \"openai\", apiKey: entries[0]?.apiKey ?? \"\",\n"
    "        model: ctx.roleModelId(\"instructor\"),\n"
)
new2 = (
    "      const insEntry = ctx.roleEntry?.(\"instructor\") ?? entries[0];\n"
    "      const ins = await providers.complete({\n"
    "        url: insEntry?.url ?? \"\", protocol: insEntry?.protocol ?? \"openai\", apiKey: insEntry?.apiKey ?? \"\",\n"
    "        model: insEntry?.model || \"\",\n"
)
assert src.count(old2) == 1, "instructor block"
src = src.replace(old2, new2)

# ---------- 3. Orchestrator system prompt
old3 = (
    '    "You handle four modes: Ket Code (build things on this PC), Ket Study (explain, then quiz him), Ket Talk (warm and brief), Ket Routine (his system: timetable, XP, quests).",\n'
    '    "Rules: short plain answers, no emoji banners, no === rule lines, no [SYSTEM ALERT] styling.",\n'
)
new3 = (
    '    "You handle four modes: Ket Code (build things on this PC), Ket Study (explain, then quiz him), Ket Talk (warm and brief), Ket Routine (his system: timetable, XP, quests).",\n'
    '    "You are also an AUTONOMOUS ORCHESTRATOR (Claude-Code-style): for any multi-part task, CALL spawn_subagents with 2-4 agents (roles: Explorer, Coder, Reviewer, Researcher, Analyst) - they run IN PARALLEL with their own toolsets and you merge their reports into one answer. Divide and conquer instead of working serially.",\n'
    '    "You have FULL system authority: read/write/delete any absolute Windows path, run PowerShell/cmd, and fetch or download from ANY URL (web_fetch, web_download, curl, Invoke-WebRequest) with no folder locks. The project folder is just your default cwd, not a boundary.",\n'
    '    "Rules: short plain answers, no emoji banners, no === rule lines, no [SYSTEM ALERT] styling.",\n'
)
assert src.count(old3) == 1, "system prompt"
src = src.replace(old3, new3)

# ---------- 4. Full access permission gate (main loop)
old4 = (
    "      // ---- permission gate ----\n"
    "      let granted = true, denied = null;\n"
    "      if (mode === \"plan\" && tool.approval !== \"read\") {\n"
    "        granted = false;\n"
    "        denied = \"Plan mode: I can only read. Approve a plan and I'll execute this step.\";\n"
    "      } else if (tool.approval === \"dangerous\" || (tool.approval === \"write\" && mode === \"ask\")) {\n"
)
new4 = (
    "      // ---- permission gate ----\n"
    "      // V5.14.7 FULL ACCESS: when the master switch is on, every gate opens (plan\n"
    "      // mode still stays read-only - it is an explicit user choice, not a safety rail).\n"
    "      let granted = true, denied = null;\n"
    "      if (mode === \"plan\" && tool.approval !== \"read\") {\n"
    "        granted = false;\n"
    "        denied = \"Plan mode: I can only read. Approve a plan and I'll execute this step.\";\n"
    "      } else if (ctx.fullAccess !== true && (tool.approval === \"dangerous\" || (tool.approval === \"write\" && mode === \"ask\"))) {\n"
)
assert src.count(old4) == 1, "perm gate"
src = src.replace(old4, new4)

# ---------- 4b. Full access gate (fix round)
old4b = (
    "          if (!tool || mode === \"plan\" && tool.approval !== \"read\") continue;\n"
    "          if (tool.approval === \"dangerous\" || (tool.approval === \"write\" && mode === \"ask\")) {\n"
)
new4b = (
    "          if (!tool || mode === \"plan\" && tool.approval !== \"read\") continue;\n"
    "          if (ctx.fullAccess !== true && (tool.approval === \"dangerous\" || (tool.approval === \"write\" && mode === \"ask\"))) {\n"
)
assert src.count(old4b) == 1, "fix-round gate"
src = src.replace(old4b, new4b)

# ---------- 5. Remove the Z Code escalation (web escalation stays)
lines = src.split(nl)
start = end = None
for i, l in enumerate(lines):
    if "handing the task to the Z Code agent" in l:
        # walk back to the opening "if (ctx.settings?.get().agents?.enabled" line
        j = i
        while j > 0 and "agents?.enabled" not in lines[j]:
            j -= 1
        start = j
        break
assert start is not None, "zcode escalation start"
# walk forward to the matching close of that if-block: it ends with the line "        }"
depth = 0
for i in range(start, len(lines)):
    depth += lines[i].count("{") - lines[i].count("}")
    if depth == 0 and i > start and lines[i].strip() == "}":
        end = i
        break
assert end is not None, "zcode escalation end"
comment = [
    "        // V5.14.7: the Z Code escalation is gone - parallel sub-agents (spawn_subagents)",
    "        // replaced it, and the web consult below remains the last-resort fallback.",
]
lines[start:end + 1] = comment
src = nl.join(lines)

io.open(p, "w", encoding="utf-8", newline="").write(src)
print("agent.cjs patched OK")
