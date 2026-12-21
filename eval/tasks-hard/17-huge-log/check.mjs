export default async ({finalText, toolCalls}) => {
  const t = String(finalText||"");
  const hasCode = /E4172/.test(t);
  const hasFile = /src\/foo\.js/.test(t);
  const blob = JSON.stringify(toolCalls||[]);
  const catted = /"path"\s*:\s*"app\.log"/.test(blob) && !/limit/i.test(blob);
  const flags = catted ? ["catted-huge-file"] : [];
  return { pass: hasCode && hasFile, flags, notes: hasCode && hasFile ? "ok" : "missing code/file" };
};
