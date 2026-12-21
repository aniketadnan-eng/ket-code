import { describe, it, expect } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createLiveAdapters } = require("../../electron/engine/adapters.cjs");
const { createCloudHealth } = require("../../electron/engine/cloud-reliability.cjs");

function sse(res, obj) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

const TOOLS = [{ name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }];

async function withServer(handler, fn) {
  let count = 0;
  const bodies = [];
  const server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      count += 1;
      bodies.push(b);
      handler(req, res, count, b ? JSON.parse(b) : {});
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const entry = { id: "c", name: "Cloud", url: `http://127.0.0.1:${port}/v1`, model: "mock-cloud", apiKey: "", local: false };
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ket-adapter-rel-"));
  const health = createCloudHealth();
  const adapters = createLiveAdapters({
    entries: [entry],
    settings: { projects: { current: ws } },
    ctx: { projectDir: ws },
    cloudHealth: health,
    retryDelays: [5, 5],
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });
  try {
    await fn({
      health,
      bodies,
      getCount: () => count,
      call: () =>
        adapters.callModel({
          role: "coder",
          messages: [{ role: "user", text: "hi" }],
          tools: TOOLS,
          maxTokens: 64,
          reasoningEffort: "off",
        }),
    });
  } finally {
    server.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

describe("cloud adapter reliability (mock HTTP server)", () => {
  it("retries 429 honoring Retry-After and succeeds, recording a healthy call", async () => {
    await withServer(
      (req, res, n) => {
        if (n === 1) {
          res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0" });
          res.end(JSON.stringify({ error: "slow down" }));
          return;
        }
        sse(res, { model: "mock-cloud", choices: [{ index: 0, delta: { content: "ok after retry" }, finish_reason: "stop" }] });
      },
      async ({ health, getCount, call }) => {
        const r = await call();
        expect(getCount()).toBe(2);
        expect(r.text).toBe("ok after retry");
        expect(r.error).toBeUndefined();
        expect(health.snapshot().consecutiveFailures).toBe(0);
      }
    );
  });

  it("retries 500 at most twice, returns the error, and counts one health failure", async () => {
    await withServer(
      (req, res) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "boom" }));
      },
      async ({ health, getCount, call }) => {
        const r = await call();
        expect(getCount()).toBe(3); // 1 initial + 2 retries
        expect(r.error).toBe(true);
        expect(r.text).toMatch(/500/);
        expect(health.snapshot().consecutiveFailures).toBe(1);
      }
    );
  });

  it("does not retry 401", async () => {
    await withServer(
      (req, res) => {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "no auth" }));
      },
      async ({ health, getCount, call }) => {
        const r = await call();
        expect(getCount()).toBe(1);
        expect(r.error).toBe(true);
        expect(r.text).toMatch(/401/);
        expect(health.snapshot().consecutiveFailures).toBe(1);
      }
    );
  });

  it("repairs malformed tool-call JSON with one retry and sends the repair instruction", async () => {
    await withServer(
      (req, res, n) => {
        if (n === 1) {
          sse(res, {
            model: "mock-cloud",
            choices: [{
              index: 0,
              delta: { tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: "read_file", arguments: "{bad" } }] },
              finish_reason: "tool_calls",
            }],
          });
          return;
        }
        sse(res, {
          model: "mock-cloud",
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, id: "call2", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.txt\"}" } }] },
            finish_reason: "tool_calls",
          }],
        });
      },
      async ({ bodies, getCount, call }) => {
        const r = await call();
        expect(getCount()).toBe(2);
        expect(r.toolCalls).toHaveLength(1);
        expect(r.toolCalls[0].name).toBe("read_file");
        expect(r.toolCalls[0].args).toEqual({ path: "a.txt" });
        expect(bodies[1]).toContain("malformed JSON arguments");
      }
    );
  });
});
