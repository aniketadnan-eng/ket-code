// The orchestrator (plan / delegate / review / apply) must honor the role models the user set in
// Settings -> Models. Before this, entriesFor() only read models.pick + fallbackOrder, so the
// planner and the reviewer always ran on entry[0] no matter what was configured.
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { entriesFor } = require("../electron/orchwiring.cjs");

const A = { id: "a", name: "A", url: "http://a/v1", model: "a-1" };
const B = { id: "b", name: "B", url: "http://b/v1", model: "b-1" };
const C = { id: "c", name: "C", url: "http://c/v1", model: "c-1" };

function stores({ roles = {}, pick = "a", order = ["b", "c"] } = {}) {
  const byId = { a: A, b: B, c: C };
  return {
    settings: { get: () => ({ models: { pick, fallbackOrder: order }, pipeline: { roles } }) },
    keystore: { secret: (id) => byId[id] ?? null, first: () => A },
  };
}

describe("orchestrator role models", () => {
  it("without a role it behaves exactly as before (pick first, then fallback order)", () => {
    expect(entriesFor(stores()).map((e) => e.id)).toEqual(["a", "b", "c"]);
  });

  it("a configured role entry goes first for that job", () => {
    expect(entriesFor(stores({ roles: { planner: "c" } }), "planner").map((e) => e.id)).toEqual(["c", "a", "b"]);
    expect(entriesFor(stores({ roles: { verifier: "b" } }), "verifier").map((e) => e.id)).toEqual(["b", "a", "c"]);
    expect(entriesFor(stores({ roles: { coder: "c" } }), "coder").map((e) => e.id)).toEqual(["c", "a", "b"]);
  });

  it("an unknown or empty role id falls back to the pick order (never a crash, never a wrong model)", () => {
    expect(entriesFor(stores({ roles: { planner: "zzz" } }), "planner").map((e) => e.id)).toEqual(["a", "b", "c"]);
    expect(entriesFor(stores({ roles: { planner: "" } }), "planner").map((e) => e.id)).toEqual(["a", "b", "c"]);
    expect(entriesFor(stores({ roles: { planner: "auto" } }), "planner").map((e) => e.id)).toEqual(["a", "b", "c"]);
  });

  it("a role entry equal to the pick is not listed twice", () => {
    expect(entriesFor(stores({ roles: { planner: "a" } }), "planner").map((e) => e.id)).toEqual(["a", "b", "c"]);
  });

  it("nothing configured at all still yields the first saved model", () => {
    const s = {
      settings: { get: () => ({ models: { pick: "", fallbackOrder: [] }, pipeline: { roles: {} } }) },
      keystore: { secret: () => null, first: () => A },
    };
    expect(entriesFor(s).map((e) => e.id)).toEqual(["a"]);
  });
});
