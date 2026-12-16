import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const { Settings } = require(path.join(appRoot, "electron", "settings.cjs"));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-e1b-"));

describe("E1b: pipeline.rounds max raised from 10 to 30", () => {
  it("keeps 20, clamps 31 to 30, clamps 0 to 1, and defaults missing to 3", () => {
    const d20 = tmp();
    fs.writeFileSync(path.join(d20, "settings.json"), JSON.stringify({ pipeline: { rounds: 20 } }));
    expect(new Settings(d20).get().pipeline.rounds).toBe(20);

    const d31 = tmp();
    fs.writeFileSync(path.join(d31, "settings.json"), JSON.stringify({ pipeline: { rounds: 31 } }));
    expect(new Settings(d31).get().pipeline.rounds).toBe(30);

    const d0 = tmp();
    fs.writeFileSync(path.join(d0, "settings.json"), JSON.stringify({ pipeline: { rounds: 0 } }));
    expect(new Settings(d0).get().pipeline.rounds).toBe(1);

    const dMissing = tmp();
    fs.writeFileSync(path.join(dMissing, "settings.json"), JSON.stringify({ pipeline: {} }));
    expect(new Settings(dMissing).get().pipeline.rounds).toBe(3);
  });
});
