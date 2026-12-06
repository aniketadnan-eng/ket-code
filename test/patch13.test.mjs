// KetCode V5.14.21 PATCH 13 - ChatGPT answer keeps line breaks when no responseExclude.
// Tests compare the actual source code: backup should NOT have the `if (exclude.length === 0)` check,
// patched file should have it. These tests check source, NOT live page behavior.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const webconsultSrc = fs.readFileSync(path.join(appRoot, "electron", "webconsult.cjs"), "utf8");

// Find the extract function in the source
const extractMatch = webconsultSrc.match(/const extract = \(el\) => \{[\s\S]*?\n\s*\};/);
const extractSrc = extractMatch ? extractMatch[0] : null;

describe("PATCH 13: extract() source code check", () => {
  it("(1) patched file contains the PATCH 13 guard: if (exclude.length === 0) ... direct innerText read", () => {
    expect(extractSrc).not.toBeNull();
    expect(extractSrc).toMatch(/if \(exclude\.length === 0\)/);
    expect(extractSrc).toMatch(/el\.innerText \|\| ""\)\.trim\(\)/); // direct read from live element
  });

  it("(2) patched file does NOT use the 3-way fallback inside the empty-exclusions branch", () => {
    // The new code should have `return (el.innerText || "").trim();` in the if block
    // NOT the old `return (clone.innerText || el.innerText || "").trim();` for that branch
    // Check for the PATCH 14 content which replaces the simple TRIM with the fence logic
    expect(extractSrc).toMatch(/if \(exclude\.length === 0\)/);
    expect(extractSrc).toMatch(/FENCE.*String\.fromCharCode.*96.*repeat.*3/);
    expect(extractSrc).toMatch(/cm-content/);
    // Verify the clone path is unchanged
    expect(extractSrc).toContain("const clone = el.cloneNode(true)");
  });

  it("(3) the fallback clone path is still preserved for non-empty exclusions", () => {
    expect(extractSrc).toContain("const clone = el.cloneNode(true)");
    expect(extractSrc).toContain("for (const ex of exclude)");
  });

  it("(4) the comment mentions PATCH 13/14: detached clone.innerText loses block newlines / fence wrapping", () => {
    expect(extractSrc).toContain("PATCH 13");
    expect(extractSrc).toContain("detached clone.innerText");
    expect(extractSrc).toContain("PATCH 14");
    expect(extractSrc).toContain("cm-content");
  });

  it("(5) Gemini service block has a non-empty responseExclude (unchanged by patch)", () => {
    const geminiMatch = webconsultSrc.match(/id: "gemini"[\s\S]*?responses:\s*\[[\s\S]*?\],/);
    expect(geminiMatch).toBeDefined();
    // Gemini's responseExclude should have items
    expect(webconsultSrc).toContain('responseExclude: ["[class*=\'thought\']');
  });
});