import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Activity } from "../src/components/Activity.jsx";

describe("Activity UI updates", () => {
  it("folds finished steps into one summary line and shows tierLabel with responseModel", () => {
    const html = renderToStaticMarkup(
      React.createElement(Activity, {
        text: "Done editing.",
        steps: [
          { id: "s1", name: "read_file", verb: "Read", target: "src/app.jsx", kind: "read" },
          { id: "s2", name: "edit_file", verb: "Edited", target: "src/app.jsx", detail: "+2 -1", kind: "edit" },
        ],
        live: false,
        tierLabel: "Cloud",
        responseModel: "qwen3.8-27b",
      })
    );
    expect(html).toContain("Read a file, edited a file");
    expect(html).toContain("Cloud · qwen3.8-27b");
    expect(html).not.toContain("Show work");
    expect(html).not.toContain("cat-live");
  });

  it("shows the Working header and no model meta while live", () => {
    const html = renderToStaticMarkup(
      React.createElement(Activity, {
        text: "Working...",
        steps: [{ id: "s1", name: "read_file", verb: "Read", target: "a.js", state: "running", kind: "read" }],
        live: true,
        startedAt: Date.now() - 2000,
        tierLabel: "Cloud",
        responseModel: "qwen3.8-27b",
      })
    );
    expect(html).toContain("act-working");
    expect(html).toContain("Working");
    expect(html).not.toContain("act-meta");
    expect(html).not.toContain("Show work");
  });
});
