import io

# ---------- webconsult.cjs: copilot recipe + merge missing defaults into existing file ----------
p = "electron/webconsult.cjs"
s = io.open(p, encoding="utf8").read()
s = s.replace('''  {
    id: "deepseek", name: "DeepSeek (web)", url: "https://chat.deepseek.com/",''',
'''  {
    id: "copilot", name: "Edge Copilot AI mode", url: "https://copilot.microsoft.com/?ref=ket",
    editors: ["textarea#userInput", "textarea[data-id=\"userInput\"]", "textarea[placeholder*=\"Ask me\"]", "textarea", "div[contenteditable=\"true\"]"],
    responses: ["[data-content=\"ai-message\"]", "[class*=\"direct-response\"]", "div[data-testid=\"conversation-response\"]", "[class*=\"response-message\"]"],
    sendButtons: ["button[aria-label*=\"Submit\"]", "button[type=\"submit\"]", "button[aria-label*=\"Send\"]"],
    loginHints: ["button[data-testid=\"sign-in-link\"]", "a[data-testid=\"sign-in-link\"]"],
  },
  {
    id: "deepseek", name: "DeepSeek (web)", url: "https://chat.deepseek.com/",''')
s = s.replace('''    this.data = readJson(this.recipesFile, null);
    if (!this.data || !Array.isArray(this.data.services)) {
      this.data = { services: DEFAULT_RECIPES };
      try { writeJsonAtomic(this.recipesFile, this.data); } catch { /* read-only profile */ }
    }''',
'''    this.data = readJson(this.recipesFile, null);
    if (!this.data || !Array.isArray(this.data.services)) {
      this.data = { services: DEFAULT_RECIPES };
      try { writeJsonAtomic(this.recipesFile, this.data); } catch { /* read-only profile */ }
    } else {
      // merge newly shipped default services into an existing recipes file (never lose user edits)
      let changed = false;
      for (const d of DEFAULT_RECIPES) {
        if (!this.data.services.some((s) => s.id === d.id)) { this.data.services.push(d); changed = true; }
      }
      if (changed) { try { writeJsonAtomic(this.recipesFile, this.data); } catch { /* best effort */ } }
    }''')
io.open(p, "w", encoding="utf8", newline="\n").write(s)
print("webconsult ok")

# ---------- tools.cjs: pc_maintenance tool ----------
p = "electron/tools.cjs"
s = io.open(p, encoding="utf8").read()
s = s.replace('''  {
    name: "memory_write", approval: "write", group: "life",''',
'''  {
    name: "pc_maintenance", approval: "write", group: "power",
    description: "SSD & PC maintenance. action=scan (read-only: drive health, TRIM state, free space). action=maintain (enables Storage Sense auto-cleanup, runs an SSD TRIM retrim, cleans temp/crash dumps/recycle bin, returns the health report).",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["scan", "maintain"] } }, required: ["action"] },
    async run({ action }, ctx) {
      const m = require("./maintenance.cjs");
      if (action === "scan") { const r = await m.scan({}); return { ok: true, ...r }; }
      const r = await m.run({ cleaner: ctx.cleaner, categories: ctx.settings?.get().autoClean.categories });
      return { ok: r.ok, summary: m.summarize(r), steps: r.steps, after: r.after };
    },
  },
  {
    name: "memory_write", approval: "write", group: "life",''')
io.open(p, "w", encoding="utf8", newline="\n").write(s)
print("tools ok")

# ---------- main.cjs: ctx.maintenance ----------
p = "electron/main.cjs"
s = io.open(p, encoding="utf8").read()
s = s.replace('''    webConsult: stores.webConsult,
    settings: stores.settings,''',
'''    webConsult: stores.webConsult,
    maintenance: require("./maintenance.cjs"),
    settings: stores.settings,''')
io.open(p, "w", encoding="utf8", newline="\n").write(s)
print("main ok")
