import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createLiveAdapters } = require("../electron/engine/adapters.cjs");

const QUESTION = "Please look at the failing test and explain why the parser returns the wrong value for a nested object argument.";
const REAL = "The parser fails because the repair step rewrites the nested object before JSON.parse runs.";

describe("Echoed web answer: adapters move to the next route", () => {
  it("skips a web route that returns the question and uses the next route", async () => {
    const ctxAskWeb = vi.fn(async () => ({ ok: true, service: "gemini", answer: QUESTION }));
    const webPoolAskText = vi.fn(async () => ({ ok: true, service: "gemini", answer: `${QUESTION}` }));
    const webConsultAsk = vi.fn(async () => ({ ok: true, service: "gemini", answer: REAL }));
    const adapters = createLiveAdapters({
      entries: [],
      settings: {},
      ctx: {
        askWeb: ctxAskWeb,
        webPool: { askText: webPoolAskText },
        webConsult: { ask: webConsultAsk },
      },
    });
    const r = await adapters.askWeb({ service: "gemini", question: QUESTION });
    expect(r.ok).toBe(true);
    expect(r.answer).toBe(REAL);
    expect(ctxAskWeb).toHaveBeenCalledTimes(1);
    expect(webPoolAskText).toHaveBeenCalledTimes(1);
    expect(webConsultAsk).toHaveBeenCalledTimes(1);
  });

  it("fails loudly when every route returns the question", async () => {
    const adapters = createLiveAdapters({
      entries: [],
      settings: {},
      ctx: {
        askWeb: vi.fn(async () => ({ ok: true, service: "gemini", answer: QUESTION })),
        webPool: { askText: vi.fn(async () => ({ ok: true, service: "gemini", answer: QUESTION })) },
        webConsult: { ask: vi.fn(async () => ({ ok: true, service: "gemini", answer: QUESTION })) },
      },
    });
    const r = await adapters.askWeb({ service: "gemini", question: QUESTION });
    expect(r.ok).toBe(false);
    expect(r.answer).toBeFalsy();
    expect(r.error).toMatch(/repeat|question|echo/i);
  });
});
