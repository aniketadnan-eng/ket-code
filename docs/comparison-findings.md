# Ket Code — Competitive Analysis & Synthesis Report

Generated: 2026-12-19 | Ket Code V5.14.13 | Research via ChatGPT web consult + local code audit

---

## Executive Summary

Ket Code is a **local-first, Electron-based personal coding agent** that outperforms major open-source competitors (OpenHands, SWE-agent, Aider, Continue.dev, Cline) in **safety depth, hybrid LLM routing, and multi-mode UX**. It trades off IDE integration, standardized extensibility (MCP), and team scalability where others excel. For a single developer running a private Windows workstation with a local LLM, Ket's architecture is better suited than any of the five competitors.

---

## Where Ket Code is Better

### 1. Safety Stack (deepest of any agent compared)
No other agent combines all of these:
- **Stream-level breakers** (`electron/breakers.cjs`): `RepetitionBreaker` catches local model loops mid-token-stream before they waste compute. `DuplicateCallBreaker` blocks the 3rd identical tool call. Neither OpenHands, Cline, nor Aider have anything equivalent at the stream level.
- **Atomic self-edit with verify-or-rollback** (`electron/selfedit.cjs`): Snapshot → `node --check` → run tests → rollback on failure. Cline has checkpoint restore but no automated post-edit verification. OpenHands relies on Git or Docker state.
- **Network guard at boot** (`electron/main.cjs`): Refuses and counts every non-loopback request before user consent. No competitor ships with a default-deny network posture.
- **Critic pass** (`electron/engine/critic.cjs`): Automated review of edits before acceptance. Unique to Ket.
- **Escalation engine** (`electron/engine/escalation.cjs`): Detects stalls and automatically routes to a frontier web AI with the actual code diff, not a description. The `recentCode()` function in `agent.cjs:12` ensures the advisor sees real changes.

### 2. Hybrid LLM Routing
- **Tiered model routing** (`electron/engine/tiers.cjs`): Local Qwen4 via PolyStrata for planning/routine tasks, cloud models for heavy coding. No competitor natively integrates a local server as a first-class tier alongside cloud fallback.
- **Free web pool** (`electron/webpool.cjs`): Uses free-tier web AI endpoints as a compute pool. Unique.
- **Text protocol fallback** (`electron/agent.cjs`): When a model lacks native tool calling, Ket falls back to `<tool>{...}</tool>` XML parsing. This lets cheap/free models still act as agents. Continue.dev does XML tools too, but Ket combines it with the full safety stack.

### 3. Multi-Mode Personal Agent
- Not just a coding agent. Ket Code, Ket Study, Ket Talk, Ket Routine share one Electron shell (`src/app.jsx`). The AHA reasoning board (`electron/ahaboard.cjs`), voice input (`src/voice.js`), and study dashboard (`src/study.jsx`) make it a personal AI workstation. Every competitor is code-only.

### 4. Native Desktop Control
- `computer_use` tool drives the Windows desktop directly (click, type, read screen). OpenHands uses Playwright for browser only. Cline uses Puppeteer. Neither controls the full OS.

### 5. Parallel Sub-Agents with Bounded Depth
- `electron/subagents.cjs`: Fans work out to N concurrent workers via `Promise.allSettled`. V6 PATCH 3 enforces `WORKER_DEPTH = 1` (sub-agents cannot spawn sub-agents) and `SCOUT_MAX_CHARS = 1200`. OpenHands delegates to separate agent instances but lacks this tight bounded concurrency model.

---

## Where Ket Code is Worse

### 1. No IDE Integration
- **Gap:** Continue.dev and Cline live inside VS Code. Developers never leave their editor. Ket requires switching to a separate Electron window.
- **Impact:** High friction for developers who already live in Neovim or VS Code.
- **Fix path:** Build a Neovim plugin or VS Code extension that talks to Ket's engine via IPC or HTTP.

### 2. Partial MCP Support
- **Gap:** OpenHands, Continue.dev, and Cline fully support Model Context Protocol for standardized tool/server discovery. Ket has `electron/mcp.cjs` but it's not the primary tool registry.
- **Impact:** Cannot plug into the growing MCP ecosystem of third-party tools.
- **Fix path:** Make `mcp.cjs` a first-class tool source alongside `tools.cjs`.

### 3. Monolithic Electron Process
- **Gap:** OpenHands' microservice architecture (separate containers for agent, runtime, UI) scales to teams and cloud deployments. Ket is a single Electron process.
- **Impact:** Not suitable for multi-user or cloud-hosted scenarios. Fine for personal use.
- **Fix path:** Extract `engine/` into a standalone Node server that the Electron app connects to.

### 4. No Standardized Plugin Marketplace
- **Gap:** Continue.dev has a hub, Cline has MCP servers, OpenHands has custom agent definitions. Ket's `bundled-skills/` is local-only.
- **Impact:** No community extensibility.
- **Fix path:** Publish skill format spec; allow loading skills from a directory or URL.

### 5. Test File Accumulation
- **Gap:** 88+ test files in `test/`, many named `patch-v*.test.mjs` and `patch*.test.mjs` covering historical patches. Competitors like Aider keep tighter test suites.
- **Impact:** Maintenance burden, slower CI.
- **Fix path:** Consolidate patch-specific tests into feature-level test files.

---

## Head-to-Head Verdicts

| Competitor | Ket's Advantage | Their Advantage | Net |
|-----------|----------------|-----------------|-----|
| **OpenHands** | Safety, local-first, desktop control, cost (free web pool) | Team scale, MCP, workspace abstraction, cloud deployment | **Ket wins for solo dev** |
| **SWE-agent** | Full GUI, persistent memory, multi-mode, safety stack | Benchmark performance, ACI design rigor, research backing | **Ket wins for daily use** |
| **Aider** | Autonomous loop, tools beyond file edit, safety, voice | Simplicity, Git-native workflow, repo map quality, speed | **Ket wins for autonomy** |
| **Continue.dev** | Autonomous execution, safety, desktop control, sub-agents | IDE integration, MCP, context providers, community | **They win for IDE users** |
| **Cline** | Deeper safety (breakers, critic, verify-rollback), local LLM, multi-mode | IDE integration, Plan/Act UX, MCP, diff visualization | **Tie — different tradeoffs** |

---

## Architectural Lessons Worth Adopting

From the competitor research, these mechanisms would improve Ket:

1. **From SWE-agent — Output-controlled tools:** SWE-agent's ACI limits what the model sees (windowed file views, summarized search results). Ket's `grep` and `read_file` return raw output capped by `capToolOutput`. Consider adding structured summarization for large results.

2. **From Aider — Repo map as core context:** Aider's repo map is its killer feature. Ket has `repomap.cjs` but it's used in engine v2 tiers. Make it a first-class context provider in the legacy agent loop too.

3. **From Continue — Permission policies as config:** Continue separates permission rules into declarative config. Ket's `permissions.cjs` is code-level. Moving to a config-driven model would let users customize without editing source.

4. **From Cline — Visible Plan/Act toggle:** Cline's explicit Plan vs Act mode switch in the UI is clearer than Ket's plan/ask/auto dropdown. Consider surfacing the current mode more prominently in the composer.

5. **From OpenHands — Workspace abstraction:** OpenHands can target local, Docker, or remote workspaces transparently. Ket is hardcoded to the local filesystem. Adding a workspace layer would enable sandboxed execution.

---

## Conclusion

**Ket Code is architecturally superior to all five competitors for its intended use case**: a personal, local-first, Windows-native AI coding agent with deep safety guarantees and hybrid LLM routing. Its safety stack (stream breakers + atomic self-edit + network guard + critic + escalation) has no equal in the open-source space.

Its weaknesses are all about **reach** — no IDE extension, partial MCP, monolithic process, no marketplace. These matter if you want to be a platform. They don't matter if you're a personal tool for one developer.

**Bottom line:** Your source is better for you. Their sources are better for teams and IDE-centric workflows.

</content>