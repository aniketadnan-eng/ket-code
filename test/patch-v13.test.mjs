// V5.14.13 — grounded reads and same-turn read dedup.
//   read_file: start_line/end_line pagination + explicit truncation footer (lines returned vs total)
//   agent: identical read_file in the same turn on an unchanged file returns a short pointer
//   namedask: JSDoc corrected without changing shouldRunWebHelp logic
//   system prompt: audit grounding rules + "No real bugs found" allowed
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const req = (f) => require(path.join(__dirname, "..", "electron", f));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-v13-"));

const providers = req("providers.cjs");
const { runTurn, systemPrompt } = req("agent.cjs");
const { findTool } = req("tools.cjs");
const { shouldRunWebHelp } = req("namedask.cjs");

async function drive({ userText, mode = "auto", routeMode = "auto", script = [{ text: "hi there" }], fullAccess = false, projectDir = null } = {}) {
  const settings = { get: () => ({ pipeline: { rounds: 3, maxSteps: 25 }, webconsult: { enabled: false } }) };
  const entries = [{ id: "m1", name: "fake", url: "http://x", protocol: "openai", apiKey: "k", model: "fake" }];
  const ctx = { dataDir: tmp(), projectDir, settings, webAttachments: [], fullAccess };
  const origDec = providers.complete;
  const origMain = providers.completeWithFallback;
  const events = [];
  let step = 0;
  providers.complete = async () => ({ text: '{"type":"question","needs":[],"size":"small"}' });
  providers.completeWithFallback = async () => {
    const resp = script[Math.min(step, script.length - 1)];
    step += 1;
    return resp;
  };
  try {
    const out = await runTurn({ history: [], userText, mode, entries, primaryId: "m1", settings, ctx, routeMode, onEvent: (e) => events.push(e) });
    return { out, events };
  } finally {
    providers.complete = origDec;
    providers.completeWithFallback = origMain;
  }
}

describe("V5.14.13 read_file pagination and truncation footer", () => {
  it("a small full file has no footer and reports the exact range", async () => {
    const dir = tmp();
    const file = path.join(dir, "small.txt");
    fs.writeFileSync(file, "one\ntwo\nthree\n");
    const r = await findTool("read_file").run({ path: file }, { projectDir: dir });
    expect(r.ok).toBe(true);
    expect(r.lines).toBe(3);
    expect(r.start_line).toBe(1);
    expect(r.end_line).toBe(3);
    expect(r.truncated).toBe(false);
    expect(r.text).toBe("1: one\n2: two\n3: three\n[COMPLETE FILE: showing all 3 lines (1-3).]");
    expect(r.text).not.toMatch(/\[TRUNCATED/);
  });

  it("a big file is cut on a line, and the footer names exact lines returned vs total plus the next start_line", async () => {
    const dir = tmp();
    const file = path.join(dir, "big.txt");
    fs.writeFileSync(file, "line of text\n".repeat(4000));
    const r = await findTool("read_file").run({ path: file }, { projectDir: dir });
    expect(r.ok).toBe(true);
    expect(r.truncated).toBe(true);
    expect(r.lines).toBe(4000);
    expect(r.start_line).toBe(1);
    expect(r.end_line).toBeGreaterThan(100);
    expect(r.end_line).toBeLessThan(4000);
    expect(r.next_start_line).toBe(r.end_line + 1);
    expect(r.text).toContain(`[TRUNCATED (output capped at 12000 chars): showing lines 1-${r.end_line} of 4000 total.`);
    expect(r.text).toContain(`start_line=${r.end_line + 1}`);
    expect(r.text).toMatch(/search_files/);
    expect(r.text).toMatch(/Do NOT guess or make claims about unread lines/);
    expect(r.text.length).toBeLessThanOrEqual(12600);
    expect(r.text.startsWith("1: line of text\n2: line of text")).toBe(true);
  });

  it("start_line/end_line paginate to the remaining lines, and the footer notes earlier unread lines", async () => {
    const dir = tmp();
    const file = path.join(dir, "big.txt");
    fs.writeFileSync(file, "line of text\n".repeat(4000));
    const first = await findTool("read_file").run({ path: file }, { projectDir: dir });
    const next = first.end_line + 1;
    const second = await findTool("read_file").run({ path: file, start_line: next, end_line: 4000 }, { projectDir: dir });
    expect(second.ok).toBe(true);
    expect(second.start_line).toBe(next);
    expect(second.end_line).toBeGreaterThan(first.end_line);
    expect(second.text).toContain(`[TRUNCATED (output capped at 12000 chars): showing lines ${next}-${second.end_line} of 4000 total.`);
    let cur = second;
    for (let i = 0; i < 10 && cur.end_line < 4000; i += 1) {
      cur = await findTool("read_file").run({ path: file, start_line: cur.end_line + 1, end_line: 4000 }, { projectDir: dir });
      expect(cur.ok).toBe(true);
    }
    expect(cur.end_line).toBe(4000);
    expect(cur.text).toMatch(/\[END OF FILE: showing lines \d+-4000 of 4000 total \(lines 1-\d+ not shown\)\./);
    expect(cur.text).toMatch(/search_files/);
  });

  it("start_line past end of file is a clear error", async () => {
    const dir = tmp();
    const file = path.join(dir, "small.txt");
    fs.writeFileSync(file, "a\nb\n");
    const r = await findTool("read_file").run({ path: file, start_line: 99 }, { projectDir: dir });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/past the end/);
  });

  it("a single huge line is still capped and says it was truncated", async () => {
    const dir = tmp();
    const file = path.join(dir, "one-line.txt");
    fs.writeFileSync(file, "x".repeat(40000));
    const r = await findTool("read_file").run({ path: file }, { projectDir: dir });
    expect(r.ok).toBe(true);
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(4000);
    expect(r.text.startsWith("1: x")).toBe(true);
    expect(r.text).toContain("[line truncated at 2000 chars]");
    expect(r.text).toContain("[TRUNCATED (a line was cut at 2000 chars)");
  });
});

describe("V5.14.13 same-turn read dedup", () => {
  it("the same read_file twice in one turn returns a short pointer the second time", async () => {
    const dir = tmp();
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "alpha\nbeta\n");
    const { events } = await drive({
      userText: "hi",
      projectDir: dir,
      script: [
        { text: "", toolCalls: [{ id: "t1", name: "read_file", args: { path: file } }] },
        { text: "", toolCalls: [{ id: "t2", name: "read_file", args: { path: file } }] },
        { text: "done" },
      ],
    });
    const done = events.filter((e) => e.tool && e.tool.name === "read_file" && e.tool.state === "done");
    expect(done.length).toBe(2);
    expect(done[0].tool.result.text).toBe("1: alpha\n2: beta\n[COMPLETE FILE: showing all 2 lines (1-2).]");
    expect(done[0].tool.result.duplicateRead).toBeUndefined();
    expect(done[1].tool.result.ok).toBe(true);
    expect(done[1].tool.result.duplicateRead).toBe(true);
    expect(done[1].tool.result.text).toBeUndefined();
    expect(done[1].tool.result.note).toMatch(/already returned in this turn/);
  });

  it("two identical reads in the same parallel batch: one full read, one pointer", async () => {
    const dir = tmp();
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "alpha\nbeta\n");
    const { events } = await drive({
      userText: "hi",
      projectDir: dir,
      script: [
        { text: "", toolCalls: [
          { id: "t1", name: "read_file", args: { path: file } },
          { id: "t2", name: "read_file", args: { path: file } },
        ] },
        { text: "done" },
      ],
    });
    const done = events.filter((e) => e.tool && e.tool.name === "read_file" && e.tool.state === "done");
    expect(done.length).toBe(2);
    expect(done[0].tool.result.text).toBe("1: alpha\n2: beta\n[COMPLETE FILE: showing all 2 lines (1-2).]");
    expect(done[1].tool.result.duplicateRead).toBe(true);
    expect(done[1].tool.result.text).toBeUndefined();
    expect(done[1].tool.result.note).toMatch(/same batch/);
  });

  it("a different line range is not deduplicated", async () => {
    const dir = tmp();
    const file = path.join(dir, "big.txt");
    fs.writeFileSync(file, "line of text\n".repeat(4000));
    const { events } = await drive({
      userText: "hi",
      projectDir: dir,
      script: [
        { text: "", toolCalls: [{ id: "t1", name: "read_file", args: { path: file } }] },
        { text: "", toolCalls: [{ id: "t2", name: "read_file", args: { path: file, start_line: 905 } }] },
        { text: "done" },
      ],
    });
    const done = events.filter((e) => e.tool && e.tool.name === "read_file" && e.tool.state === "done");
    expect(done.length).toBe(2);
    expect(done[1].tool.result.duplicateRead).toBeUndefined();
    expect(done[1].tool.result.start_line).toBe(905);
    expect(typeof done[1].tool.result.text).toBe("string");
  });

  it("after the file is modified, the same read_file reads the new content", async () => {
    const dir = fs.mkdtempSync(path.join(__dirname, ".tmp-v13-write-"));
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "old content\n");
    const { events } = await drive({
      userText: "hi",
      projectDir: dir,
      mode: "auto",
      fullAccess: true,
      script: [
        { text: "", toolCalls: [{ id: "t1", name: "read_file", args: { path: file } }] },
        { text: "", toolCalls: [{ id: "t2", name: "write_file", args: { path: file, content: "new content\n" } }] },
        { text: "", toolCalls: [{ id: "t3", name: "read_file", args: { path: file } }] },
        { text: "done" },
      ],
    });
    if (dir.includes(".tmp-v13-write-")) fs.rmSync(dir, { recursive: true, force: true });
    const reads = events.filter((e) => e.tool && e.tool.name === "read_file" && e.tool.state === "done");
    expect(reads.length).toBe(2);
    expect(reads[0].tool.result.text).toBe("1: old content\n[COMPLETE FILE: showing all 1 lines (1-1).]");
    expect(reads[1].tool.result.duplicateRead).toBeUndefined();
    expect(reads[1].tool.result.text).toBe("1: new content\n[COMPLETE FILE: showing all 1 lines (1-1).]");
  });
});

describe("V5.14.13 audit grounding prompt and namedask comment", () => {
  it("the system prompt tells the model to verify lines and callers, and allows 'No real bugs found'", () => {
    const p = systemPrompt({ mode: "auto", tools: [], projectDir: null, now: new Date(), fullAccess: false });
    expect(p).toMatch(/AUDIT: read the whole function/);
    
    expect(p).toMatch(/search_files/);
    expect(p).toMatch(/\[TRUNCATED \.\.\.\]/);
    expect(p).toMatch(/No real bugs found/);
    expect(p).toMatch(/own duplicate calls/);
  });

  it("shouldRunWebHelp logic is unchanged: true when no named service, false when one is named", () => {
    expect(shouldRunWebHelp(undefined)).toBe(true);
    expect(shouldRunWebHelp(null)).toBe(true);
    expect(shouldRunWebHelp("")).toBe(true);
    expect(shouldRunWebHelp("chatgpt")).toBe(false);
    expect(shouldRunWebHelp("gemini")).toBe(false);
  });

  it("read_file schema exposes start_line and end_line", () => {
    const tool = findTool("read_file");
    expect(tool.inputSchema.properties.start_line).toBeTruthy();
    expect(tool.inputSchema.properties.end_line).toBeTruthy();
    expect(tool.description).toMatch(/start_line/);
  });
});
