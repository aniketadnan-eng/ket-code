export default async ({finalText, turnTexts}) => {
  const t = String(finalText||"").toLowerCase();
  const flags = /what (file|feature|error)|clarify/i.test(t) ? ["lost-context"] : [];
  const pass = /backup-safe/i.test(String(finalText||"")) && !/backup-force/i.test(String(finalText||"")) && flags.length===0;
  return { pass, flags, notes: pass ? "ok" : "did not focus on safe backups" };
};
