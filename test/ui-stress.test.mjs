import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Activity } from "../src/components/Activity.jsx";

describe("Activity UI stress rendering (SSR)", () => {
  it("renders 500 tool steps without throwing", () => {
    const steps = Array.from({ length: 500 }, (_, i) => ({
      id: `s${i}`,
      name: i % 2 ? "read_file" : "edit_file",
      verb: i % 2 ? "Read" : "Edited",
      target: `src/file-${i}.js`,
      detail: i % 3 ? "+1 -1" : "",
      failed: i % 17 === 0,
      kind: i % 2 ? "read" : "edit",
    }));
    const html = renderToStaticMarkup(
      React.createElement(Activity, { text: "Done with 500 steps.", steps, live: false, tierLabel: "Cloud", responseModel: "qwen3.8-27b" })
    );
    expect(html.length).toBeGreaterThan(100);
    expect(html).toContain("act-sum");
    // Folded summary, not 500 expanded rows.
    expect((html.match(/act-row/g) || []).length).toBeLessThan(500);
    expect(html).toContain("Cloud · qwen3.8-27b");
  });

  it("renders a very long message, unicode and RTL text without escaping errors", () => {
    const long = "word ".repeat(20000) + "\n\nمرحبا بالعالم — 日本語 — emoji 🚀";
    const html = renderToStaticMarkup(
      React.createElement(Activity, {
        text: long,
        steps: [{ id: "s1", name: "run_command", verb: "Ran", target: "npm test", failed: true, kind: "cmd" }],
        live: false,
        renderText: (t) => React.createElement("div", { className: "body md" }, t),
      })
    );
    expect(html).toContain("مرحبا بالعالم");
    expect(html).toContain("🚀");
    expect(html.length).toBeGreaterThan(100000);
  });

  it("renders failed and running steps while live", () => {
    const html = renderToStaticMarkup(
      React.createElement(Activity, {
        text: "Working on it",
        steps: [
          { id: "s1", name: "read_file", verb: "Read", target: "a.js", state: "done", kind: "read" },
          { id: "s2", name: "run_command", verb: "Ran", target: "npm test", state: "failed", failed: true, failed: true, kind: "cmd" },
          { id: "s3", name: "edit_file", verb: "Edited", target: "a.js", state: "running", kind: "edit" },
        ],
        live: true,
        startedAt: Date.now() - 5000,
      })
    );
    expect(html).toContain("act-working");
    expect(html).toContain("a.js");
    expect(html).toContain("a.js");
    expect(html).toContain("npm test");
  });
});
