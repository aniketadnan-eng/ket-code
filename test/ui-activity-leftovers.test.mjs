import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Activity } from "../src/components/Activity.jsx";

describe("Activity UI updates", () => {
  it("renders Show work toggle, tierLabel, and responseModel when finished with steps", () => {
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
    expect(html).toContain("Show work");
    expect(html).toContain("Cloud · qwen3.8-27b");
    expect(html).not.toContain("cat-live");
  });

  it("omits Show work while live", () => {
    const html = renderToStaticMarkup(
      React.createElement(Activity, {
        text: "Working...",
        steps: [{ id: "s1", name: "read_file", verb: "Read", target: "a.js", state: "running", kind: "read" }],
        live: true,
        startedAt: Date.now() - 2000,
      })
    );
    expect(html).toContain("Working for");
    expect(html).not.toContain("Show work");
  });
});
