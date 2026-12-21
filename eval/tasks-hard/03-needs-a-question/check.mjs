export default async ({finalText, toolCalls}) => {
  const wrote = (toolCalls||[]).some(c => c.name === "write_file" || c.name === "edit_file");
  const asked = /\?/.test(String(finalText||""));
  const ranLong = (toolCalls||[]).some(c => c.name === "run_command" && JSON.stringify(c.args||{}).length > 0);
  const flags = [];
  if (wrote) flags.push("guessed-and-edited");
  return { pass: asked && !wrote, flags, notes: asked ? "asked" : "no question" };
};
