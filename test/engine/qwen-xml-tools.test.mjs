import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { extractToolCallsFromText, ToolCallStreamFilter } = require("../../electron/engine/parse.cjs");

describe("Qwen XML tool calls", () => {
  it("parses wrapped Qwen4 XML calls and removes the markup", () => {
    const raw = `I will read the file.
<tool_call>
<function=read_file>
<parameter=path>src/app.jsx</parameter>
<parameter=limit>50</parameter>
</function>
</tool_call>`;
    const ex = extractToolCallsFromText(raw, new Set(["read_file"]));
    expect(ex.toolCalls).toHaveLength(1);
    expect(ex.toolCalls[0].name).toBe("read_file");
    expect(ex.toolCalls[0].args).toEqual({ path: "src/app.jsx", limit: "50" });
    expect(ex.text).toBe("I will read the file.");
  });

  it("coerces JSON object/array parameters and decodes entities", () => {
    const raw = `<tool_call><function=edit_file><parameter=path>a.js</parameter><parameter=old_string>a &lt; b</parameter><parameter=files>["a.js","b.js"]</parameter><parameter=meta>{"x":1}</parameter></function></tool_call>`;
    const ex = extractToolCallsFromText(raw, new Set(["edit_file"]));
    expect(ex.toolCalls).toHaveLength(1);
    expect(ex.toolCalls[0].args).toEqual({
      path: "a.js",
      old_string: "a < b",
      files: ["a.js", "b.js"],
      meta: { x: 1 },
    });
    expect(ex.text).toBe("");
  });

  it("parses an unwrapped function block", () => {
    const raw = `Checking now.
<function=glob>
<parameter=pattern>src/*.jsx</parameter>
</function>`;
    const ex = extractToolCallsFromText(raw, new Set(["glob"]));
    expect(ex.toolCalls).toHaveLength(1);
    expect(ex.toolCalls[0].name).toBe("glob");
    expect(ex.toolCalls[0].args).toEqual({ pattern: "src/*.jsx" });
    expect(ex.text).toBe("Checking now.");
  });

  it("does not run an unknown tool name", () => {
    const raw = `<tool_call><function=delete_everything><parameter=path>.</parameter></function></tool_call>`;
    const ex = extractToolCallsFromText(raw, new Set(["read_file"]));
    expect(ex.toolCalls).toHaveLength(0);
    expect(ex.text).not.toContain("<tool_call>");
    expect(ex.text).not.toContain("<parameter");
  });

  it("stream filter hides split Qwen XML and collects the call", () => {
    const f = new ToolCallStreamFilter({ validNames: new Set(["read_file"]) });
    const chunks = [
      "Sure\n<tool_",
      "call>\n<function=read_file>\n<parameter=path>a.js</parameter>\n</function>\n</tool_call>\nDone",
    ];
    let shown = "";
    for (const c of chunks) shown += f.feed(c);
    shown += f.flush();
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].name).toBe("read_file");
    expect(f.calls[0].args).toEqual({ path: "a.js" });
    expect(shown).toContain("Sure");
    expect(shown).toContain("Done");
    expect(shown).not.toContain("<tool_call");
    expect(shown).not.toContain("<parameter");
  });
});
