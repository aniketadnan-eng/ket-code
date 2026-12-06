import io

# ---------- tools.cjs: ask_zcode tool ----------
p = "electron/tools.cjs"
s = io.open(p, encoding="utf8").read()
s = s.replace('''  {
    name: "web_consult", approval: "write", group: "web",''',
'''  {
    name: "ask_zcode", approval: "write", group: "agents",
    description: "Escalate a task to the real Z Code agent (runs headless in the project folder with its own tools and login). Use when stuck, when tools fail repeatedly, or when a second independent agent should verify. Returns Z Code's report.",
    inputSchema: { type: "object", properties: { prompt: { type: "string", description: "Self-contained instruction for Z Code, including any failure details" }, cwd: { type: "string", description: "Working folder (default: project)" }, mode: { type: "string", enum: ["yolo", "edit", "build", "plan"] } }, required: ["prompt"] },
    async run({ prompt, cwd, mode }, ctx) {
      const zc = require("./zcode.cjs");
      const settingsMode = ctx.settings?.get().agents?.zcodeMode ?? "yolo";
      const r = await zc.ask(prompt, { cwd: cwd ? resolveInProject(ctx.projectDir, cwd) : ctx.projectDir, mode: mode ?? settingsMode, timeoutMs: 900000 });
      return r.ok ? { ok: true, agent: "Z Code", output: r.output, durationMs: r.durationMs } : r;
    },
  },
  {
    name: "web_consult", approval: "write", group: "web",''')
s = s.replace('''function resolveInProject(projectDir, p) {''', '''function resolveInProject(projectDir, p) {  // (kept name; used by several tools)''')
io.open(p, "w", encoding="utf8", newline="\n").write(s)
print("tools ok")

# ---------- agent.cjs: escalation chain (Z Code -> web) + fix-it round + failure digest ----------
p = "electron/agent.cjs"
s = io.open(p, encoding="utf8").read()

# failure digest + escalation in the main loop catch
s = s.replace('''      // every local model failed -> last resort: consult a free web AI (if enabled)
      const autoConsult = ctx.settings?.get().webconsult?.autoOnFailure !== false && ctx.webConsult && !signal?.aborted;
      if (autoConsult) {
        emit({ stage: "Consulting web", note: "all models failed — asking a free web AI" });
        try {
          const r = await ctx.webConsult.ask(truncate(userText, 6000), { timeoutMs: 120000 });
          if (r.ok) { finalText = `[From ${r.service} web — all local models failed]\\n\\n${r.answer}`; stopped = false; break; }
          emit({ error: `Web consult (${r.service ?? "web"}): ${r.reason}` });
        } catch (e2) { emit({ error: `Web consult failed: ${e2.message}` }); }
      }
      throw e; // the REAL error, verbatim (fix-pack §A5)''',
'''      turnFailures.push(`models: ${e.message}`);
      // every local model failed -> escalation ladder: Z Code agent, then a free web AI.
      // He said: "it shouldn't return error — one of the agents should say why it failed
      // and try its best to fix it." If both escalations fail, the error carries the digest.
      if (!signal?.aborted) {
        const digest = turnFailures.length ? `\\nFailure log:\\n- ${turnFailures.slice(-6).join("\\n- ")}` : "";
        if (ctx.settings?.get().agents?.enabled !== false) {
          emit({ stage: "Escalating", note: "all models failed — handing the task to the Z Code agent" });
          try {
            const zc = require("./zcode.cjs");
            const r = await zc.ask(`The local AI models in Ket Code failed to answer. Diagnose why they failed (one line each), then do your best to fulfil the original request.\\n\\nOriginal request:\\n${userText}${digest}`, { cwd: ctx.projectDir, mode: ctx.settings?.get().agents?.zcodeMode ?? "yolo", timeoutMs: 900000 });
            if (r.ok) { finalText = `[Handled by the Z Code agent after the local models failed]\\n\\n${r.output}`; stopped = false; break; }
            turnFailures.push(`zcode: ${r.error}`);
            emit({ error: `Z Code escalation: ${r.error}` });
          } catch (e2) { turnFailures.push(`zcode: ${e2.message}`); emit({ error: `Z Code escalation failed: ${e2.message}` }); }
        }
        if (ctx.settings?.get().webconsult?.autoOnFailure !== false && ctx.webConsult) {
          emit({ stage: "Consulting web", note: "asking a free web AI" });
          try {
            const r = await ctx.webConsult.ask(truncate(userText, 6000), { timeoutMs: 120000 });
            if (r.ok) { finalText = `[From ${r.service} web — all local models failed]\\n\\n${r.answer}`; stopped = false; break; }
            turnFailures.push(`web consult: ${r.reason}`);
            emit({ error: `Web consult (${r.service ?? "web"}): ${r.reason}` });
          } catch (e2) { turnFailures.push(`web consult: ${e2.message}`); emit({ error: `Web consult failed: ${e2.message}` }); }
        }
        const e2 = new Error(`All models failed and both escalations (Z Code agent, web AI) could not complete.${digest}`);
        e2.status = e.status;
        throw e2;
      }
      throw e; // the REAL error, verbatim (fix-pack §A5)''')

# declare the digest collector next to the loop vars
s = s.replace('''  let steps = 0, finalText = "", stopped = false;
  const deadline = Date.now() + 300000; // hard cap for one turn: 5 minutes''',
'''  let steps = 0, finalText = "", stopped = false;
  const turnFailures = [];
  const deadline = Date.now() + 300000; // hard cap for one turn: 5 minutes''')

# fix-it round: after the loop, if failures happened, run one bounded diagnosis+fix round
s = s.replace('''  // never end a turn with a silent empty reply: summarise tool results, or say why it failed
  if (!finalText && !stopped) {''',
'''  // "it shouldn't return error — one of the agents should say why it failed and try its
  // best to fix it": one bounded diagnosis+fix round when actions failed
  const failedActions = toolResults.filter((t) => t.result && (t.result.ok === false || t.result.denied));
  if (!stopped && !finalText && failedActions.length && Date.now() < deadline) {
    emit({ stage: "Diagnosing", note: `${failedActions.length} action${failedActions.length > 1 ? "s" : ""} failed — attempting fixes` });
    const fixList = failedActions.map((t) => `${t.name}(${JSON.stringify(truncateDeep(t.args, 200))}) -> ${JSON.stringify(truncateDeep(t.result, 300))}`).join("\\n");
    msgs.push({ role: "user", text: `Some actions failed:\\n${fixList}\\n\\nFor each failure: state the root cause in one line, then attempt ONE fix with tools. If it cannot be fixed, say exactly why.` });
    try {
      const fixRes = await callWithFallbacks({
        entries, primaryId,
        cfg: { messages: msgs, tools: textMode ? undefined : toolDefs({}), maxTokens: 2500, temperature: 0.3, stream: true },
        onEvent: (ev) => { if (ev.text) emit({ token: ev.text }); if (ev.error) emit({ error: ev.error }); },
        signal, timeoutMs: 90000, usage: ctx.usage, dailyCap: ctx.dailyCap ?? 0,
      });
      ctx.usage?.record(primaryId);
      const fixCalls = textMode ? parseTextToolCalls(fixRes.text ?? "") : (fixRes.toolCalls ?? []);
      if (fixCalls.length && steps < maxSteps) {
        for (const call of fixCalls.slice(0, 3)) {
          const tool = findTool(call.name);
          if (!tool || mode === "plan" && tool.approval !== "read") continue;
          if (tool.approval === "dangerous" || (tool.approval === "write" && mode === "ask")) {
            if (ctx.alwaysAllowed?.includes(tool.name)) { emit({ stage: "Fixing", note: tool.name }); try { await tool.run(call.args ?? {}, ctx); } catch { /* counted below */ } }
            // otherwise: do not silently run dangerous fixes — report instead
            continue;
          }
          emit({ stage: "Fixing", note: tool.name });
          let r2;
          try { r2 = await tool.run(call.args ?? {}, ctx); } catch (e2) { r2 = { ok: false, error: String(e2.message ?? e2) }; }
          toolResults.push({ name: call.name, args: call.args, result: r2 });
        }
        finalText = fixRes.text ?? "";
      } else if (fixRes.text) {
        finalText = fixRes.text;
      }
    } catch { /* fix round is best-effort; the failure digest below still reports */ }
  }

  // never end a turn with a silent empty reply: summarise tool results, or say why it failed
  if (!finalText && !stopped) {''')

# STAGE label for the new tool group
s = s.replace('''const STAGE_BY_TOOL = {
  files: "Coding", shell: "Coding", life: "Organising", routine: "Organising",
  power: "Acting", web: "Searching",
};''',
'''const STAGE_BY_TOOL = {
  files: "Coding", shell: "Coding", life: "Organising", routine: "Organising",
  power: "Acting", web: "Searching", agents: "Consulting",
};''')

io.open(p, "w", encoding="utf8", newline="\n").write(s)
print("agent ok")

# ---------- settings.cjs: agents defaults ----------
p = "electron/settings.cjs"
s = io.open(p, encoding="utf8").read()
s = s.replace('''  webconsult: {''',
'''  agents: {
    enabled: S("bool", true),
    zcodeMode: S("enum", "yolo", { enum: ["yolo", "edit", "build", "plan"] }),
  },
  webconsult: {''')
io.open(p, "w", encoding="utf8", newline="\n").write(s)
print("settings ok")

# ---------- settings.jsx: escalation card on the Privacy page ----------
p = "src/settings.jsx"
s = io.open(p, encoding="utf8").read()
s = s.replace('''      {page === "Data" && (''',
'''      {page === "Privacy" && settings && (
        <div className="card">
          <h3>Z Code escalation (Ket asks the real Z Code agent when stuck)</h3>
          <Row label="Enabled" hint="headless Z Code runs in your project folder with its own login — the failure digest is handed over too"><Switch on={settings.agents.enabled} onChange={(v) => patchKey("agents.enabled", v)} /></Row>
          <Row label="Permission mode for Z Code" hint="yolo = fully autonomous (default, what you asked for)">
            <select value={settings.agents.zcodeMode} onChange={(e) => patchKey("agents.zcodeMode", e.target.value)}>
              <option value="yolo">yolo — autonomous</option>
              <option value="edit">edit — file edits only</option>
              <option value="build">build — asks for changes</option>
              <option value="plan">plan — read-only advice</option>
            </select>
          </Row>
        </div>
      )}

      {page === "Data" && (''')
io.open(p, "w", encoding="utf8", newline="\n").write(s)
print("settings.jsx ok")
