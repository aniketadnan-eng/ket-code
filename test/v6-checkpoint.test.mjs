// KetCode V6.0 — PATCH 4 tests: atomic snapshot checkpoints & instant rollback.
// Spec TASK 4 coverage: modify an existing file + create a new file, roll back, and verify
// original bytes/CRLF + SHA256 match 100%, the new file is removed (with empty parents
// pruned), the manifest records hashes/existence flags, checkpoints stay strictly inside
// <rootDir>\.ket\checkpoints, traversal paths are rejected, and auto-prune keeps 20.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const req = (f) => require(path.join(__dirname, "..", "electron", f));
const { createCheckpoint, rollbackCheckpoint, listCheckpoints, pruneCheckpoints, MAX_CHECKPOINTS, sha256Buf } = req("checkpoint.cjs");

const ORIGINAL = Buffer.from("keep v1\r\nline two\r\n", "utf8"); // CRLF on purpose
let root;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v6-checkpoint-"));
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "keep.txt"), ORIGINAL);
  fs.writeFileSync(path.join(root, "docs", "other.txt"), "untouched\r\n");
});
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

const read = (rel) => fs.readFileSync(path.join(root, rel));

describe("PATCH 4 — atomic snapshot checkpoints & instant rollback", () => {
  it("exports the spec surface; prune keeps the most recent 20", () => {
    expect(typeof createCheckpoint).toBe("function");
    expect(typeof rollbackCheckpoint).toBe("function");
    expect(typeof listCheckpoints).toBe("function");
    expect(MAX_CHECKPOINTS).toBe(20);
  });

  it("checkpoint dir is strictly inside <rootDir>\\.ket\\checkpoints", async () => {
    const cp = await createCheckpoint(root, "inside-root", ["docs/keep.txt"]);
    expect(cp.ok).toBe(true);
    expect(cp.dir.startsWith(path.join(root, ".ket", "checkpoints"))).toBe(true);
    expect(fs.existsSync(path.join(cp.dir, "manifest.json"))).toBe(true);
  });

  it("manifest records rel paths, SHA256 of the ORIGINAL bytes and existence flags", async () => {
    const cp = await createCheckpoint(root, "manifest-check", ["docs/keep.txt", "docs/not-yet.txt"]);
    const m = JSON.parse(fs.readFileSync(path.join(cp.dir, "manifest.json"), "utf8"));
    expect(m.label).toBe("manifest-check");
    expect(m.files).toHaveLength(2);
    const kept = m.files.find((f) => f.rel === "docs/keep.txt");
    expect(kept.existed).toBe(true);
    expect(kept.sha256).toBe(sha256Buf(ORIGINAL));
    const missing = m.files.find((f) => f.rel === "docs/not-yet.txt");
    expect(missing.existed).toBe(false);
    expect(missing.sha256).toBe(null);
  });

  it("rollback restores modified bytes 100% (CRLF + SHA256) and deletes files created after the snapshot", async () => {
    const cp = await createCheckpoint(root, "pre-edit", ["docs/keep.txt", "docs/new.txt"]);
    // Edit the existing file (losing its CRLFs) and create the new one:
    fs.writeFileSync(path.join(root, "docs", "keep.txt"), "changed by the agent\n", "utf8"); // LF-only edit
    fs.writeFileSync(path.join(root, "docs", "new.txt"), "created after checkpoint\n");
    expect(read("docs/keep.txt")).not.toEqual(ORIGINAL);

    const res = await rollbackCheckpoint(root, cp.id);
    expect(res.ok).toBe(true);
    expect(res.restored).toBe(1);
    expect(res.deleted).toBe(1);
    expect(read("docs/keep.txt")).toEqual(ORIGINAL); // byte-for-byte: CRLF preserved
    expect(sha256Buf(read("docs/keep.txt"))).toBe(sha256Buf(ORIGINAL));
    expect(fs.existsSync(path.join(root, "docs", "new.txt"))).toBe(false);
    expect(read("docs/other.txt")).toEqual(Buffer.from("untouched\r\n")); // bystanders untouched
  });

  it("rollback deletes a created file's EMPTY parent dirs, stopping at the root", async () => {
    const cp = await createCheckpoint(root, "deep-create", ["tmp/only/deep/file.txt"]);
    fs.mkdirSync(path.join(root, "tmp", "only", "deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "tmp", "only", "deep", "file.txt"), "new\n");
    const res = await rollbackCheckpoint(root, cp.id);
    expect(res.ok).toBe(true);
    expect(res.deleted).toBe(1);
    expect(fs.existsSync(path.join(root, "tmp"))).toBe(false); // tmp, tmp/only, tmp/only/deep all gone
    expect(res.removedDirs).toContain("tmp/only/deep");
  });

  it("a corrupted snapshot aborts the rollback WITHOUT touching the working tree", async () => {
    const cp = await createCheckpoint(root, "corrupt-case", ["docs/keep.txt"]);
    fs.writeFileSync(path.join(root, "docs", "keep.txt"), "agent edit gone wrong\n");
    fs.appendFileSync(path.join(cp.dir, "files", "docs", "keep.txt"), "TAMPERED");
    const res = await rollbackCheckpoint(root, cp.id);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/corrupted/i);
    expect(read("docs/keep.txt")).toEqual(Buffer.from("agent edit gone wrong\n")); // untouched
    fs.writeFileSync(path.join(root, "docs", "keep.txt"), ORIGINAL); // restore for later tests
  });

  it("a missing snapshot aborts cleanly; an unknown id errors", async () => {
    const cp = await createCheckpoint(root, "missing-case", ["docs/keep.txt"]);
    fs.rmSync(path.join(cp.dir, "files", "docs", "keep.txt"));
    const res = await rollbackCheckpoint(root, cp.id);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/missing/i);
    const bad = await rollbackCheckpoint(root, "no-such-checkpoint");
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/not found/i);
  });

  it("traversal guards: absolute paths, '..' and .ket internals are rejected; ids cannot escape", async () => {
    const cp = await createCheckpoint(root, "bad-paths", ["/etc/passwd", "../escape.txt", ".ket/sneaky"]);
    expect(cp.ok).toBe(false);
    expect(cp.error).toMatch(/no valid relative paths/i);
    expect(cp.id).toBeUndefined(); // rejected before anything was created
    const badId = await rollbackCheckpoint(root, "..\\..\\Desktop");
    expect(badId.ok).toBe(false);
    expect(badId.error).toMatch(/invalid checkpointId/i);
    const empty = await createCheckpoint(root, "no-paths", []);
    expect(empty.ok).toBe(false);
  });

  it("listCheckpoints returns newest first with label + fileCount; empty root gives []", async () => {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v6-list-empty-"));
    expect(await listCheckpoints(fresh)).toEqual([]);
    fs.rmSync(fresh, { recursive: true, force: true });

    const a = await createCheckpoint(root, "list-first", ["docs/keep.txt"]);
    await new Promise((r) => setTimeout(r, 5)); // ensure distinct createdAt milliseconds
    const b = await createCheckpoint(root, "list-second", ["docs/keep.txt", "docs/other.txt"]);
    const list = await listCheckpoints(root);
    expect(list.length).toBeGreaterThanOrEqual(2);
    expect(list[0].label).toBe("list-second"); // newest first
    expect(list[0].fileCount).toBe(2);
    expect(list.find((x) => x.id === a.id).fileCount).toBe(1);
    expect(list.every((x) => typeof x.createdAt === "string" && x.createdAt.length > 0)).toBe(true);
  });

  it("auto-prune keeps only the most recent 20 snapshots (disk stays tiny)", async () => {
    // Fresh root so the count is exactly the 23 created here: createCheckpoint prunes
    // after every write, so the three oldest must be gone by the end of the loop.
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v6-prune-"));
    fs.writeFileSync(path.join(fresh, "a.txt"), "a\r\n");
    try {
      for (let i = 1; i <= 23; i += 1) {
        const r = await createCheckpoint(fresh, `prune-cp${String(i).padStart(2, "0")}`, ["a.txt"]);
        expect(r.ok).toBe(true);
      }
      const list = await listCheckpoints(fresh);
      expect(list).toHaveLength(20);
      expect(list.some((x) => x.label === "prune-cp01")).toBe(false);
      expect(list.some((x) => x.label === "prune-cp02")).toBe(false);
      expect(list.some((x) => x.label === "prune-cp03")).toBe(false);
      expect(list.some((x) => x.label === "prune-cp23")).toBe(true);
      expect(list[0].label).toBe("prune-cp23"); // newest survives
      const dirs = fs.readdirSync(path.join(fresh, ".ket", "checkpoints"));
      expect(dirs).toHaveLength(20); // pruned snapshot dirs are really gone from disk
      const pruned = await pruneCheckpoints(fresh);
      expect(pruned.kept).toBe(20);
      expect(pruned.removed).toBe(0); // idempotent: nothing left over to remove
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  });
});