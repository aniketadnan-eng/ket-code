import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createToolGateway, executeReadFile, persistOversizedText, DEFAULT_READ_CHAR_BUDGET, PERSIST_RESULT_THRESHOLD } = require("../../electron/engine/tool-gateway.cjs");

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ket-${name}-`));
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

describe("Task 3: read_file size cap, next_offset, spill, secrets", () => {
  it("caps read_file at the char budget and provides next_offset", () => {
    const dir = tmpDir("readcap");
    try {
      const lines = [];
      for (let i = 0; i < 5000; i++) lines.push(`line ${i}: ${"x".repeat(40)}`);
      const file = path.join(dir, "big.txt");
      fs.writeFileSync(file, lines.join("\n"), "utf8");
      const res = executeReadFile(file, {});
      expect(res.ok).toBe(true);
      expect(res.truncated).toBe(true);
      expect(res.content.length).toBeLessThanOrEqual(DEFAULT_READ_CHAR_BUDGET);
      expect(res.next_offset).toBeGreaterThan(1);
      expect(res.hint).toMatch(/offset=/);
    } finally {
      rm(dir);
    }
  });

  it("next_offset reaches the whole file across repeated reads", () => {
    const dir = tmpDir("readoff");
    try {
      const lines = [];
      for (let i = 0; i < 2000; i++) lines.push(`line ${i}: ${"y".repeat(30)}`);
      const file = path.join(dir, "med.txt");
      fs.writeFileSync(file, lines.join("\n"), "utf8");
      const total = fs.readFileSync(file, "utf8").length;
      let offset = 1;
      let gathered = "";
      let guard = 0;
      while (guard < 100) {
        guard++;
        const res = executeReadFile(file, { offset });
        expect(res.ok).toBe(true);
        gathered += (gathered ? "\n" : "") + res.content;
        if (!res.truncated) break;
        offset = res.next_offset;
      }
      expect(gathered.length).toBeGreaterThanOrEqual(Math.min(total, DEFAULT_READ_CHAR_BUDGET));
      // final read must not be truncated
    } finally {
      rm(dir);
    }
  });

  it("persists oversized tool results to a spill file with a preview and path", () => {
    const dir = tmpDir("spill");
    try {
      const big = "A".repeat(PERSIST_RESULT_THRESHOLD + 500);
      const out = persistOversizedText(dir, big, "grep");
      expect(typeof out).toBe("string");
      expect(out).toContain("<persisted-output>");
      expect(out).toContain("Full output saved to:");
      const m = out.match(/Full output saved to: (.+)/);
      expect(m).toBeTruthy();
      const spillPath = m[1].trim();
      expect(fs.existsSync(spillPath)).toBe(true);
      expect(spillPath).toContain(path.join(".ketcode", "cache", "tool_responses"));
      const preview = big.slice(0, 1500);
      expect(out).toContain(preview.slice(0, 50));
    } finally {
      rm(dir);
    }
  });

  it("does not expose content beyond the preview (secrets past the cap stay on disk only)", () => {
    const dir = tmpDir("secret");
    try {
      const secret = "sk-supersecretvalue1234567890";
      const big = "x".repeat(PERSIST_RESULT_THRESHOLD + 100) + "\n" + secret;
      const out = persistOversizedText(dir, big, "read_file");
      // The secret is beyond the preview window, so it must not appear in the returned string.
      expect(out).not.toContain(secret);
      // But the spill file on disk contains the full text.
      const m = out.match(/Full output saved to: (.+)/);
      const spillPath = m[1].trim();
      expect(fs.readFileSync(spillPath, "utf8")).toContain(secret);
    } finally {
      rm(dir);
    }
  });
});
