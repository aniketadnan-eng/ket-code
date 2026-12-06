import io

p = "electron/main.cjs"
src = io.open(p, encoding="utf-8", newline="").read()
nl = "\r\n" if "\r\n" in src else "\n"

# ---------- 1. agentContext: roleEntry, fullAccess, home-dir default
old = (
    "// ---------------------------------------------------------------- agent turns\n"
    "function agentContext() {\n"
    "  const { Memory } = require(\"./tools.cjs\");\n"
    "  return {\n"
    "    projectDir: stores.settings.get().projects.current || app.getAppPath(),\n"
)
new = (
    "// ---------------------------------------------------------------- agent turns\n"
    "function agentContext() {\n"
    "  const { Memory } = require(\"./tools.cjs\");\n"
    "  const os = require(\"node:os\");\n"
    "  const home = os.homedir();\n"
    "  // V5.14.7: role settings hold SAVED-MODEL IDs; resolve them to the FULL provider\n"
    "  // entry (url+model+key) so role calls actually hit the configured model.\n"
    "  const roleEntry = (role) => {\n"
    "    const id = stores.settings.get().pipeline.roles?.[role];\n"
    "    if (!id) return null;\n"
    "    return stores.keystore.secret(id) || null;\n"
    "  };\n"
    "  const ctx = {\n"
    "    // V5.14.7: no project picked -> the user's home folder is the cwd (no \"Pick project\"\n"
    "    // wall); every tool accepts absolute paths anywhere on the PC regardless.\n"
    "    homeDir: home,\n"
    "    projectDir: stores.settings.get().projects.current || home,\n"
)
assert src.count(old) == 1, "agentContext head"
src = src.replace(old, new)

# the context object previously ended with `return {` ... `  };` — retarget its tail
old = (
    "    toolMode: \"auto\",\n"
    "    roleModelId: (role) => stores.settings.get().pipeline.roles?.[role] || \"\",\n"
    "    setProject: (abs) => stores.settings.set({ projects: { current: abs } }),\n"
    "    requestApproval,\n"
    "  };\n"
    "}\n"
)
new = (
    "    toolMode: \"auto\",\n"
    "    roleModelId: (role) => stores.settings.get().pipeline.roles?.[role] || \"\",\n"
    "    roleEntry,\n"
    "    // V5.14.7 Claude-Code-style parallel sub-agents: per-turn wiring lands in runChatTurn\n"
    "    fullAccess: stores.settings.get().fullAccess === true,\n"
    "    runSubagents: null, // bound per turn (needs the turn's entries/emit/signal)\n"
    "    setProject: (abs) => stores.settings.set({ projects: { current: abs } }),\n"
    "    requestApproval,\n"
    "  };\n"
    "  return ctx;\n"
    "}\n"
)
assert src.count(old) == 1, "ctx tail"
src = src.replace(old, new)

# ---------- 2. runChatTurn: bind sub-agents to the live turn + guard checkpoints
old = (
    "  const perm = permMode ?? stores.settings.get().permissionMode ?? \"ask\";\n"
    "  if (perm !== \"plan\") {\n"
    "    try { await stores.checkpoints.make(stores.settings.get().projects.current || app.getAppPath(), sessionId); } catch { /* best effort */ }\n"
    "  }\n"
)
new = (
    "  const perm = permMode ?? stores.settings.get().permissionMode ?? \"ask\";\n"
    "  const projectDir = stores.settings.get().projects.current || require(\"node:os\").homedir();\n"
    "  // V5.14.7: NEVER auto-checkpoint the home folder — for Aniket it is itself a git\n"
    "  // repo, and a checkpoint there would `git add -A` the entire user profile.\n"
    "  const home = require(\"node:os\").homedir();\n"
    "  const checkpointable = projectDir && projectDir !== home;\n"
    "  if (perm !== \"plan\" && checkpointable) {\n"
    "    try { await stores.checkpoints.make(projectDir, sessionId); } catch { /* best effort */ }\n"
    "  }\n"
    "  const turnCtx = agentContext();\n"
    "  // V5.14.7: bind the parallel sub-agent engine to THIS turn's model list, event\n"
    "  // stream and abort signal, so the spawn_subagents tool runs live workers.\n"
    "  const { runSubagents } = require(\"./subagents.cjs\");\n"
    "  turnCtx.runSubagents = (tasks) => runSubagents(tasks, {\n"
    "    ctx: turnCtx, entries, emit: (e) => send(e), signal: ctl.signal, mode: perm,\n"
    "    roleEntry: turnCtx.roleEntry(\"coder\"),\n"
    "  });\n"
)
assert src.count(old) == 1, "runChatTurn checkpoint block"
src = src.replace(old, new)

old = "      entries, primaryId: entries[0].id, settings: stores.settings, ctx: agentContext(),"
new = "      entries, primaryId: entries[0].id, settings: stores.settings, ctx: turnCtx,"
assert src.count(old) == 1, "runTurn ctx arg"
src = src.replace(old, new)

io.open(p, "w", encoding="utf-8", newline="").write(src)
print("main.cjs patched OK")
