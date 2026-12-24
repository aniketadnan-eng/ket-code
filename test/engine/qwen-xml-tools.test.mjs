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

  it("parses the invoke/parameter-name dialect (Qwen Code port)", () => {
    const raw = `Reading now.
<invoke name="read_file">
<parameter name="path">src/app.jsx</parameter>
<parameter name="limit">25</parameter>
</invoke>`;
    const ex = extractToolCallsFromText(raw, new Set(["read_file"]));
    expect(ex.toolCalls).toHaveLength(1);
    expect(ex.toolCalls[0].name).toBe("read_file");
    expect(ex.toolCalls[0].args).toEqual({ path: "src/app.jsx", limit: "25" });
    expect(ex.text).toBe("Reading now.");
  });

  it("keeps indentation inside values (strips only one delimiting newline)", () => {
    const raw = `<tool_call><function=edit_file><parameter=path>a.js</parameter><parameter=old_string>\n    if (x) {\n        y();\n    }\n</parameter></function></tool_call>`;
    const ex = extractToolCallsFromText(raw, new Set(["edit_file"]));
    expect(ex.toolCalls).toHaveLength(1);
    expect(ex.toolCalls[0].args.old_string).toBe("    if (x) {\n        y();\n    }");
  });

  it("does not dispatch XML calls inside a fenced code block, example, or comment", () => {
    const fence = "Here is the format:\n\n```xml\n<function=read_file>\n<parameter=path>a.js</parameter>\n</function>\n```";
    const ex1 = extractToolCallsFromText(fence, new Set(["read_file"]));
    expect(ex1.toolCalls).toHaveLength(0);
    expect(ex1.text).toContain("<function=read_file>");

    const example = "Example:\n<example>\n<function=read_file><parameter=path>a.js</parameter></function>\n</example>";
    const ex2 = extractToolCallsFromText(example, new Set(["read_file"]));
    expect(ex2.toolCalls).toHaveLength(0);
    expect(ex2.text).toContain("<example>");

    const comment = "<!-- <function=read_file><parameter=path>a.js</parameter></function> -->";
    const ex3 = extractToolCallsFromText(comment, new Set(["read_file"]));
    expect(ex3.toolCalls).toHaveLength(0);
  });

  it("rejects a block with a duplicate parameter name", () => {
    const raw = `<tool_call><function=read_file><parameter=path>a.js</parameter><parameter=path>b.js</parameter></function></tool_call>`;
    const ex = extractToolCallsFromText(raw, new Set(["read_file"]));
    expect(ex.toolCalls).toHaveLength(0);
  });

  it("stream filter streams <example> as text and does not dispatch XML in a fence", () => {
    const f = new ToolCallStreamFilter({ validNames: new Set(["read_file"]) });
    let shown = "";
    for (const c of ["Docs:\n<example>\n<function=read_file><parameter=path>a.js</parameter></function>\n</exa", "mple>\nEnd"]) shown += f.feed(c);
    shown += f.flush();
    expect(f.calls).toHaveLength(0);
    expect(shown).toContain("<example>");
    expect(shown).toContain("End");

    const g = new ToolCallStreamFilter({ validNames: new Set(["read_file"]) });
    let shown2 = "";
    for (const c of ["```xml\n<function=read_file><parameter=path>a.js</parameter></function>\n```\n"])
      shown2 += g.feed(c);
    shown2 += g.flush();
    expect(g.calls).toHaveLength(0);
    expect(shown2).toContain("<function=read_file>");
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
