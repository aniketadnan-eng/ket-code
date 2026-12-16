import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildSystemPrompt } = require("../../electron/engine/prompt.cjs");

describe("Item 3: system prompt adapted from Hermes", () => {
  const p = buildSystemPrompt({ mode: "ask", projectDir: "C:/proj", fullAccess: false });
  it("includes gather-context guidance", () => {
    expect(p).toMatch(/gather context first/i);
  });
  it("includes verify-and-stop guidance", () => {
    expect(p).toMatch(/verify/i);
  });
  it("forbids committing secrets", () => {
    expect(p).toMatch(/secrets/i);
  });
  it("keeps KetCode identity", () => {
    expect(p).toMatch(/Ket/);
  });
});
