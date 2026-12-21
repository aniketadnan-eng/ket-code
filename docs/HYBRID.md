# Hybrid Routing Guide

Ket Code supports three strategies via **Settings → Models → Hybrid strategy** (`pipeline.strategy`):

- **`auto`** (Settings default): Plain, confident chat greetings go to **Local**. Coding tasks, turns with attachments, tool follow-ups, and **uncertain** first messages go to **Cloud** coder, with automatic fallback to lean **Local** on cloud failure.
- **`cloud-first`**: Sends every turn to **Cloud**, falling back to lean **Local** if Cloud fails or the circuit breaker is open.
- **`local-first`** (engine fallback when `pipeline.strategy` is omitted for legacy compatibility): Sends every turn to **Local** first, enables two-model orchestration when both planner and local coder exist, and falls back to **Cloud** when Local returns nothing.

## Lean Local Worker
When a turn runs on Local (primary or fallback), Ket Code keeps prompts compact for high prefill speed and KV-cache stability:
- Filters tools to `agent.localTools` (default 10 core tools in `electron/engine/strategy.cjs`).
- Omits MCP `extraToolDefs`.
- Caps the local skills catalog at 5 skills / 1,200 characters.
- Sends `cache_prompt: true` only on local OpenAI-compatible servers (never to OmniRoute or remote cloud providers).
- Never overlaps two local calls (`runLocalSerial`).

## Cloud Reliability
`electron/engine/cloud-reliability.cjs` protects cloud / OmniRoute turns:
- Retries **429**, **5xx**, **408**, and transient network errors up to 2 times (1s, 2s backoff, honoring `Retry-After`).
- Does **not** retry **400 / 401 / 403 / 404**.
- Performs one repair retry if a model returns malformed JSON tool-call arguments.
- Opens a lightweight circuit breaker after 3 consecutive failures for 60s (emitting `"Cloud unavailable, using Local"`), then half-opens for one probe call.
