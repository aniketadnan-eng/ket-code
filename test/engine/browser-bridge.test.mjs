import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { findBrowser, buildLaunchArgs, isHttpUrl, capText, capText: _cap } = require("../../electron/browser-bridge.cjs");

describe("browser bridge", () => {
  it("finds the first existing browser path", () => {
    const paths = ["C:/nope/chrome.exe", "C:/Stedding/chrome.exe"];
    expect(findBrowser((p) => p === "C:/Stedding/chrome.exe", paths)).toBe("C:/Stedding/chrome.exe");
    expect(findBrowser(() => false, paths)).toBe(null);
  });

  it("launches the browser light: devtools port, process limits, no RTX GPU", () => {
    const args = buildLaunchArgs(9222);
    expect(args[0]).toBe("--remote-debugging-port=9222");
    expect(args).toContain("--renderer-process-limit=2");
    expect(args).toContain("--process-per-site");
    expect(args).toContain("--disable-gpu");
  });

  it("accepts only http(s) URLs", () => {
    expect(isHttpUrl("https://example.com/a")).toBe(true);
    expect(isHttpUrl("http://example.com")).toBe(true);
    expect(isHttpUrl("file:///C:/Windows/win.ini")).toBe(false);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("not a url")).toBe(false);
  });

  it("caps and tidies page text", () => {
    expect(capText("  a\r\nb  \n\n\n\nc  ")).toBe("a\nb\n\nc");
    expect(capText("x".repeat(50), 10)).toContain("trimmed");
  });
});
