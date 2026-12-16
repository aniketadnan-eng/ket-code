// KetCode V6.0 — PATCH 5 tests: autonomous plan -> act -> verify loop + headless CLI.
// Spec TASK 5 coverage (note: the spec text was truncated mid-task, so these tests pin the
// stated contract): bounded loop (maxSteps=20, maxRetriesPerStep=3), structured ledger at
// .ket\current-plan.json with pending/in_progress/verified/failed buckets, checkpoint
// rollback on failed steps, critic gate, cloud-planner fallback, and `node bin\ket-cli.cjs`
// end-to-end. Everything runs injected/offline — no network, no PolyStrata, no app data.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const req = (f) => require(path.join(__dirname, "..", "electron", f));
const { runAutonomousTask, PlanLedger, parsePlanJson, DEFAULTS, STATUSES } = req("autonomous.cjs");
const { CircuitBreaker } = req("cloud-pool.cjs");

const ENTRY = (id) => ({ id, name: id, url: `http://${id}.invalid/v1`, protocol: "openai", model: "test-model", apiKey: "" });
const okResult = (text) => ({ text, toolCalls: [], stop: "stop" });
const freshBreaker = () => new CircuitBreaker({ cooldownMs: 60000, now: () => 1000 });
const CLI = path.join(__dirname, "..", "bin", "ket-cli.cjs");

let root;
const ORIGINAL_WORK = Buffer.from("original\r\n", "utf8"); // CRLF on purpose

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v6-autonomous-"));
  fs.writeFileSync(path.join(root, "good.js"), "function okFn() {\r\n  return 1;\r\n}\r\n");
  fs.writeFileSync(path.join(root, "bad.js"), "function bad( {\r\n"); // deliberate syntax error
  fs.writeFileSync(path.join(root, "work.txt"), ORIGINAL_WORK);
});
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

const readLedger = (dir = root) => JSON.parse(fs.readFileSync(path.join(dir, ".ket", "current-plan.json"), "utf8"));

describe("PATCH 5 — autonomous plan -> act -> verify loop + headless CLI", () => {
  it("exports the spec surface with bounded defaults (20 steps / 3 retries)", () => {
    expect(typeof runAutonomousTask).toBe("function");
    expect(typeof PlanLedger).toBe("function");
    expect(DEFAULTS.maxSteps).toBe(20);
    expect(DEFAULTS.maxRetriesPerStep).toBe(3);
    expect(STATUSES).toEqual(["pending", "in_progress", "verified", "failed"]);
  });

  it("happy path: explicit plan -> all steps verified -> ledger persisted at .ket\\current-plan.json", async () => {
    const r = await runAutonomousTask("refactor the module", {
      rootDir: root,
      plan: [{ description: "step A", files: [] }, { description: "step B", files: ["good.js"] }],
      execute: async () => ({ ok: true, detail: "done" }),
      verify: async () => ({ ok: true }),
    });
    expect(r.ok).toBe(true);
    expect(r.status).toBe("complete");
    expect(r.planSource).toBe("explicit");
    expect(r.summary).toMatchObject({ total: 2, verified: 2, failed: 0, pending: 0 });
    const ledger = readLedger();
    expect(ledger.status).toBe("complete");
    expect(ledger.goal).toBe("refactor the module");
    expect(ledger.steps).toHaveLength(2);
    expect(ledger.steps.every((s) => s.status === "verified")).toBe(true);
  });

  it("bounded retries: a failing step gets EXACTLY maxRetriesPerStep attempts, then fails", async () => {
    let calls = 0;
    const r = await runAutonomousTask("failing goal", {
      rootDir: root,
      plan: [{ description: "will fail", files: [] }],
      maxRetriesPerStep: 2,
      execute: async () => { calls += 1; return { ok: false, detail: "boom" }; },
    });
    expect(calls).toBe(2); // bounded — never loops endlessly on a dead step
    expect(r.status).toBe("failed");
    expect(r.ok).toBe(false);
    expect(r.steps[0]).toMatchObject({ status: "failed", attempts: 2 });
    expect(r.steps[0].error).toMatch(/boom/);
    expect(readLedger().status).toBe("failed"); // persisted, not just in-memory
  });

  it("a failed step rolls back its checkpoint — edited bytes are restored 100%", async () => {
    const r = await runAutonomousTask("edit work.txt", {
      rootDir: root,
      plan: [{ description: "edit work.txt", files: ["work.txt"] }],
      maxRetriesPerStep: 1,
      execute: async () => {
        fs.writeFileSync(path.join(root, "work.txt"), "edited by agent\n"); // mutating attempt
        return { ok: false, detail: "boom" };
      },
    });
    expect(r.status).toBe("failed");
    expect(r.steps[0].checkpointId).toBeTruthy(); // checkpointed BEFORE mutating
    expect(fs.readFileSync(path.join(root, "work.txt"))).toEqual(ORIGINAL_WORK); // CRLF + bytes intact
  });

  it("critic gate: FAIL verdict rejects the step (bounded); PASS verdict verifies it", async () => {
    const diff = "+++ b/x.js\n+const a = 1;\n";
    const base = {
      rootDir: root, entries: [ENTRY("c")], breaker: freshBreaker(),
      plan: [{ description: "produce a diff", files: [] }],
      execute: async () => ({ ok: true, diff }),
    };
    const failJson = '{"verdict":"FAIL","issues":[{"file":"x.js","line":1,"severity":"error","fix":"guard a"}]}';
    const r1 = await runAutonomousTask("critic goal", { ...base, maxRetriesPerStep: 1, callProvider: async () => okResult(failJson) });
    expect(r1.status).toBe("failed");
    expect(r1.steps[0].error).toMatch(/critic FAIL/);

    const passJson = '{"verdict":"PASS","issues":[]}';
    const r2 = await runAutonomousTask("critic goal pass", { ...base, callProvider: async () => okResult(passJson) });
    expect(r2.status).toBe("complete");
    expect(r2.steps[0].status).toBe("verified");
  });

  it("planner: cloud JSON plan is used; malformed cloud output falls back to the deterministic local plan", async () => {
    const planJson = '{"steps":[{"id":"s1","description":"first step","files":[]},{"id":"s2","description":"second step","files":[]}]}';
    const r = await runAutonomousTask("plan with cloud", {
      rootDir: root, entries: [ENTRY("p")], breaker: freshBreaker(),
      callProvider: async () => okResult(planJson),
    });
    expect(r.planSource).toBe("cloud");
    expect(r.status).toBe("complete");
    expect(r.steps.map((s) => s.description)).toEqual(["first step", "second step"]);

    const r2 = await runAutonomousTask("plan malformed", {
      rootDir: root, entries: [ENTRY("p")], breaker: freshBreaker(),
      callProvider: async () => okResult("Sure! I will get back to you with the plan shortly, no worries."),
    });
    expect(r2.planSource).toBe("local"); // fallback guarantee: never crash on a dumb worker
    expect(r2.status).toBe("complete");
    expect(r2.steps).toHaveLength(1);
  });

  it("parsePlanJson unit: fenced JSON parses, prose/empty/invalid plans return null", () => {
    expect(parsePlanJson('{"steps":[{"description":"x"}]}', 20)).toHaveLength(1);
    expect(parsePlanJson('```json\n{"steps":[{"description":"x"}]}\n```', 20)).toHaveLength(1);
    expect(parsePlanJson("no json here at all", 5)).toBe(null);
    expect(parsePlanJson('{"steps":[]}', 5)).toBe(null);
    expect(parsePlanJson('{"steps":[{"description":"x"},{"description":"y"}]}', 1)).toHaveLength(1); // maxSteps cap
  });

  it("maxSteps cap: a 5-step plan with maxSteps=2 runs 2, drops 3, status is partial (not complete)", async () => {
    const plan = [1, 2, 3, 4, 5].map((n) => ({ description: `step number ${n}`, files: [] }));
    const r = await runAutonomousTask("big goal", {
      rootDir: root, plan, maxSteps: 2,
      execute: async () => ({ ok: true }),
    });
    expect(r.droppedSteps).toBe(3);
    expect(r.steps).toHaveLength(2);
    expect(r.summary.verified).toBe(2);
    expect(r.status).toBe("partial");
    expect(r.ok).toBe(false);
  });

  it("default act/verify is the deterministic node --check gate — no tools, no cloud", async () => {
    const r = await runAutonomousTask("check files parse", {
      rootDir: root,
      plan: [
        { description: "check good.js", files: ["good.js"] },
        { description: "check bad.js", files: ["bad.js"] },
      ],
    });
    expect(r.steps[0].status).toBe("verified");
    expect(r.steps[1].status).toBe("failed");
    expect(r.steps[1].attempts).toBe(DEFAULTS.maxRetriesPerStep); // bounded by default
    expect(r.status).toBe("partial");
  });

  it("a caller-aborted signal stops the loop with status aborted (never a provider failure)", async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await runAutonomousTask("aborted goal", {
      rootDir: root, plan: [{ description: "never runs", files: [] }], signal: ac.signal,
      execute: async () => ({ ok: true }),
    });
    expect(r.status).toBe("aborted");
    expect(r.ok).toBe(false);
    expect(r.steps[0].status).toBe("pending");
  });

  it("PlanLedger unit: invalid statuses throw; buckets track all four states; writes are atomic to disk", () => {
    const led = new PlanLedger(root, "ledger-unit-goal");
    led.setSteps([
      { id: "s1", description: "a", status: "pending" },
      { id: "s2", description: "b", status: "verified" },
    ]);
    expect(() => led.update("s1", { status: "bogus" })).toThrow(/invalid ledger status/);
    led.update("s1", { status: "in_progress" });
    const buckets = led.buckets();
    expect(buckets.in_progress).toHaveLength(1);
    expect(buckets.verified).toHaveLength(1);
    expect(led.summary()).toMatchObject({ total: 2, in_progress: 1, verified: 1 });
    const onDisk = readLedger();
    expect(onDisk.steps.find((s) => s.id === "s1").status).toBe("in_progress");
  });

  it("CLI: --help exits 0, missing goal / unknown option exit 2", () => {
    const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 30000, env: { ...process.env, KET_CLOUD_PROVIDERS: "" } });
    const help = runCli(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/Usage/);
    const noGoal = runCli([]);
    expect(noGoal.status).toBe(2);
    expect(noGoal.stderr).toMatch(/goal is required/);
    const bogus = runCli(["some goal", "--bogus-flag"]);
    expect(bogus.status).toBe(2);
    expect(bogus.stderr).toMatch(/unknown option/);
  });

  it("CLI end-to-end: `node bin\\ket-cli.cjs \"task\" --root <dir> --json` completes locally and persists the ledger", () => {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "ket-v6-cli-e2e-"));
    try {
      fs.writeFileSync(path.join(fresh, "ok.js"), "const x = 1;\r\n");
      const r = spawnSync(process.execPath, [CLI, "verify the project parses cleanly", "--root", fresh, "--json"], {
        encoding: "utf8", timeout: 30000, env: { ...process.env, KET_CLOUD_PROVIDERS: "" },
      });
      expect(r.status).toBe(0); // exit 0 = complete
      const out = JSON.parse(r.stdout);
      expect(out.status).toBe("complete");
      expect(out.planSource).toBe("local"); // no cloud configured -> deterministic local path
      expect(out.ok).toBe(true);
      expect(fs.existsSync(path.join(fresh, ".ket", "current-plan.json"))).toBe(true);
      expect(readLedger(fresh).status).toBe("complete");
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  });
});