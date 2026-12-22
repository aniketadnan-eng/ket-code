// Claude multi-account: extra keys per saved model, encrypted at rest, and a 429
// on one key rotates to the next before the provider is treated as failed.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = path.join(__dirname, "..");
const req = (m) => require(path.join(appRoot, "electron", m));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-acct-"));

describe("keystore multi-account", () => {
  it("stores extra keys encrypted, keeps them on edit, and switches the active key", () => {
    const { Keystore, memorySafe } = req("keystore.cjs");
    const ks = new Keystore(tmp(), { safe: memorySafe() });
    const saved = ks.save({ name: "Claude", url: "https://api.anthropic.com/v1", protocol: "anthropic", model: "claude-x", apiKey: "primary-key" });
    const added = ks.addAccount(saved.id, { name: "work", apiKey: "second-key" });
    expect(added.ok).toBe(true);
    const listed = JSON.stringify(ks.list());
    expect(listed.includes("primary-key")).toBe(false);
    expect(listed.includes("second-key")).toBe(false);

    const sec = ks.secret(saved.id);
    expect(sec.apiKey).toBe("primary-key");
    expect(sec.accounts.map((a) => a.apiKey)).toEqual(["primary-key", "second-key"]);

    expect(ks.selectAccount(saved.id, added.account.id).ok).toBe(true);
    expect(ks.secret(saved.id).apiKey).toBe("second-key");

    // Editing the model without touching accounts must not drop the extra key.
    ks.save({ ...ks.get(saved.id), name: "Claude 2" });
    expect(ks.secret(saved.id).accounts).toHaveLength(2);

    expect(ks.removeAccount(saved.id, added.account.id).accounts).toHaveLength(1);
    expect(ks.secret(saved.id).apiKey).toBe("primary-key");
  });
});

describe("cloud pool account rotation", () => {
  it("switches to the next key after a 429 instead of failing the provider", async () => {
    const { dispatchWorkerTask, resetPool } = req("cloud-pool.cjs");
    resetPool();
    const entry = {
      id: "claude",
      name: "Claude",
      url: "https://api.anthropic.com/v1",
      model: "claude-x",
      accounts: [
        { id: "a1", name: "one", apiKey: "k1" },
        { id: "a2", name: "two", apiKey: "k2" },
      ],
    };
    const seen = [];
    const notes = [];
    const callProvider = async (e) => {
      seen.push(e.apiKey);
      if (e.apiKey === "k1") {
        const err = new Error("429 rate limit");
        err.status = 429;
        throw err;
      }
      return { text: "A complete analysis answer that is long enough to validate." };
    };
    const res = await dispatchWorkerTask(
      { kind: "analysis", prompt: "review this" },
      [entry],
      { callProvider, timeoutMs: 1000, sleep: async () => {}, random: () => 0, onEvent: (e) => notes.push(e.note || "") }
    );
    expect(res.ok).toBe(true);
    expect(res.provider).toBe("claude");
    expect(seen[0]).toBe("k1");
    expect(seen.at(-1)).toBe("k2");
    expect(notes.join(" ")).toMatch(/switching account/i);
  });
});
