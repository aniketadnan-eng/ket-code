# Ket Code vs Open-Source AI Coding Assistants

Generated: 2026-12-19 | Ket Code V5.14.13

---

## 1. Architecture Overview

| Tool | Type | Runtime | Language | UI |
|------|------|---------|----------|----|
| **Ket Code** | Standalone desktop app | Electron 33 + Node.js | JS (CJS/MJS) + React JSX | Custom React UI + overlay |
| **Aider** | CLI tool | Python | Python | Terminal (no GUI) |
| **Cline** | VS Code extension | VS Code + Node.js | TypeScript | VS Code sidebar webview |
| **Roo Code** | VS Code extension (Cline fork) | VS Code + Node.js | TypeScript | VS Code sidebar webview |
| **Continue** | IDE extension | VS Code/JetBrains + Node/Python | TypeScript + Python | IDE sidebar + inline |
| **OpenHands** | Autonomous agent server | Docker + Python | Python | Web UI (React) |
| **SWE-agent** | Autonomous agent CLI | Docker + Python | Python | Terminal / API |

---

## 2. Codebase Size

| Tool | Files (approx) | LOC (approx) | Repo size |
|------|---------------|-------------|-----------|
| **Ket Code** | 375 files (154 .mjs, 94 .cjs, 11 .jsx) | ~80K+ (renderer alone: app.jsx 81KB, app.css 87KB) | ~10 MB (excl. node_modules) |
| **Aider** | ~200 .py files | ~40K LOC | ~5 MB |
| **Cline** | ~300 .ts files | ~50K LOC | ~15 MB |
| **Roo Code** | ~350 .ts files | ~60K LOC | ~18 MB |
| **Continue** | ~1000+ files (monorepo) | ~150K LOC | ~80 MB |
| **OpenHands** | ~500 .py files | ~60K LOC | ~20 MB |
| **SWE-agent** | ~100 .py files | ~15K LOC | ~3 MB |

---

## 3. Agent Loop & Turn Flow

### Ket Code (`electron/agent.cjs`, `electron/engine/core-loop.cjs`)
- **Pipeline per turn**: Decider (question vs task classifier) → optional Instructor plan → worker loop with tools → final reply
- **Bounded by**: `settings.pipeline.rounds` and `maxSteps`
- **Text protocol fallback**: If model has no native tool calling, uses `<tool>{"name":…}</tool>` XML tags so cheap/free models can still act
- **Modes**: `plan` (read-only), `ask` (every mutation needs approval click), `auto` (mutations run; dangerous ones still ask)
- **Anti-fabrication**: `DuplicateCallBreaker`, `makeStreamGuard`, `ExecutionLedger`, `checkAntiFabrication`, `checkPostToolTruth`, `checkUnplannedBailout` in `breakers.cjs`
- **Context compaction**: Proactive compaction via `compaction.cjs` when context grows large
- **File mentions**: `@src/app.jsx` syntax reads up to 3 files (40KB each) as context

### Aider
- **Flow**: User message → repo map generation → LLM call with file context → parse edit blocks → apply to git → commit
- **No multi-step loop**: One-shot per user message (asks again if needed)
- **Git-native**: Every change is a git commit; rollback via `git revert`
- **Repo map**: Uses tree-sitter to build a compact map of symbols/tags

### Cline / Roo Code
- **Flow**: User message → system prompt with file context → LLM tool calls (read_file, write_file, execute_command, etc.) → loop until done
- **Auto-approve mode**: Can skip confirmations for safe operations
- **VS Code API**: Uses `vscode.workspace.fs` for file ops, `vscode.window.terminals` for shell
- **Roo addition**: Multi-agent "modes" (Code, Architect, Ask, Debug, Orchestrator) with custom mode definitions

### Continue
- **Flow**: Chat or inline-edit → streams response → applies diffs
- **No autonomous loop**: Primarily single-turn (chat) or guided multi-step (inline edit)
- **Context providers**: Pluggable system for injecting docs, URLs, terminal output, etc.

### OpenHands
- **Flow**: Task → PlanningAgent → delegates to specialized agents (CoderAgent, BrowserAgent, etc.) → sandbox execution → evaluation
- **Event-driven**: Actions produce Observations; agent reacts in a loop
- **Docker sandbox**: All code runs in isolated containers
- **Multi-agent**: Built-in delegation between specialized agent types

### SWE-agent
- **Flow**: Issue description → trajectory planning → bash/file commands in Docker → patch generation → evaluation
- **Designed for benchmarks**: Optimized for SWE-bench style issue resolution
- **Custom bash environment**: Restricted command set with guardrails

---

## 4. LLM Support & Routing

### Ket Code (`electron/providers.cjs`, `electron/engine/router.cjs`, `electron/engine/tiers.cjs`)
- **Multi-tier routing**: Cloud Coder (frontier models) + Local Qwen (local LLM via PolyStrata on port 8080)
- **Role-based model assignment**: Pipeline roles (decider, instructor, worker) can each use different saved models
- **Keystore**: Encrypted model credentials stored locally via Electron `safeStorage`
- **Fallback chain**: `models.fallbackOrder` array — tries next model on failure
- **Web-first routing**: Certain needs (image gen, long text, second opinion) auto-route to web AI services
- **Local model optimization**: Smaller history caps for local models (`LOCAL_HISTORY_RESULT_CHARS`, `LOCAL_HISTORY_TURN_CHARS`)
- **Text protocol for weak models**: XML `<tool>` tags for models without native function calling

### Aider
- **Provider support**: OpenAI, Anthropic, DeepSeek, local (Ollama, LM Studio), many more via LiteLLM
- **Model selection**: CLI flags (`--model`, `--weak-model`, `--editor-model`)
- **No tiered routing**: Single model per session (can switch manually)
- **Cost tracking**: Built-in token/cost estimation

### Cline / Roo Code
- **Provider support**: OpenRouter, Anthropic, OpenAI, AWS Bedrock, GCP Vertex, Ollama, LM Studio, vLLM, etc.
- **API key management**: Stored in VS Code secrets
- **No local/cloud tiering**: Pick one provider per session
- **Roo addition**: Can configure different models per "mode"

### Continue
- **Provider support**: Extensive — OpenAI, Anthropic, Ollama, LM Studio, HuggingFace, Cohere, Mistral, etc.
- **Tab autocomplete model**: Separate model for completions vs chat
- **Config file**: `~/.continue/config.json` defines all models
- **No automatic routing**: User picks model from dropdown

### OpenHands
- **Provider support**: Via LiteLLM — supports 100+ providers
- **Configuration**: Environment variables or config file
- **No tiered routing**: Single model configured per run
- **Cost awareness**: Token usage tracking

### SWE-agent
- **Provider support**: OpenAI, Anthropic, local models via LiteLLM
- **Optimized for specific models**: Prompts tuned for GPT-4/Claude
- **No routing**: Single model per trajectory

---

## 5. Key Features Comparison

| Feature | Ket Code | Aider | Cline | Roo | Continue | OpenHands | SWE-agent |
|---------|----------|-------|-------|-----|----------|-----------|-----------|
| **Standalone desktop app** | ✅ | ❌ (CLI) | ❌ (ext) | ❌ (ext) | ❌ (ext) | ✅ (web) | ❌ (CLI) |
| **Multi-step agent loop** | ✅ | ❌ | ✅ | ✅ | ⚠️ limited | ✅ | ✅ |
| **Sub-agent spawning** | ✅ | ❌ | ❌ | ⚠️ modes | ❌ | ✅ | ❌ |
| **Local LLM support** | ✅ (PolyStrata) | ✅ (Ollama) | ✅ (Ollama) | ✅ (Ollama) | ✅ (Ollama) | ✅ | ✅ |
| **Cloud/local tiered routing** | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Computer use (desktop)** | ✅ | ❌ | ✅ (browser) | ✅ | ❌ | ✅ (browser) | ❌ |
| **Memory system** | ✅ (long-term + profile) | ❌ | ❌ | ❌ | ❌ | ⚠️ state | ❌ |
| **Skills system** | ✅ (loadable skills) | ❌ | ❌ | ✅ (custom modes) | ❌ | ✅ (agents) | ❌ |
| **Self-editing** | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Self-review via web AI** | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Web consultation** | ✅ (ghost browser) | ❌ | ✅ (browser) | ✅ | ❌ | ✅ | ❌ |
| **MCP plugin support** | ✅ | ❌ | ✅ | ✅ | ❌ | ❌ | ❌ |
| **Git integration** | ⚠️ (optional) | ✅ (core) | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Study/routine modes** | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Overlay/popup UI** | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Voice input** | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **PDF processing** | ✅ (local extract) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Network guard** | ✅ (blocks outbound) | ❌ | ❌ | ❌ | ❌ | ✅ (sandbox) | ✅ (sandbox) |
| **Encrypted keystore** | ✅ (Electron safeStorage) | ❌ | ✅ (VS Code secrets) | ✅ | ❌ | ❌ | ❌ |
| **Safe-state snapshots** | ✅ | ❌ (use git) | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Notification queue** | ✅ (rate-limited) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Cron/scheduled tasks** | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Anti-fabrication guards** | ✅ (breakers.cjs) | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ (guardrails) |
| **Context compaction** | ✅ | ✅ (repo map) | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Benchmark optimized** | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ (SWE-bench) |

---

## 6. Testing Strategy

| Tool | Framework | Test count | Approach |
|------|-----------|-----------|----------|
| **Ket Code** | Vitest | 135 files / 1203 tests | Unit + integration + engine e2e + selftest + smoke |
| **Aider** | pytest | ~500+ tests | Unit + integration + real LLM calls in CI |
| **Cline** | Jest + Playwright | ~200+ tests | Unit + e2e VS Code extension tests |
| **Roo Code** | Jest + Playwright | ~250+ tests | Same as Cline + mode-specific tests |
| **Continue** | Jest + pytest | ~300+ tests | Extension tests + server tests |
| **OpenHands** | pytest | ~400+ tests | Unit + integration + SWE-bench eval |
| **SWE-agent** | pytest | ~100+ tests | Trajectory eval on SWE-bench |

Ket Code's testing is notable for:
- Per-patch regression test files (`test/patch35-memory-context.test.mjs`)
- Engine v2 dedicated test suite (`test/engine/` — 30+ files)
- `--selftest` and `--smoke` CLI modes for runtime verification
- Routine/study feature tests separate from coding tests

---

## 7. Dependencies & Footprint

### Ket Code (from `package.json`)
- **Runtime deps**: `@huggingface/transformers`, `dompurify`, `lucide-react`, `marked`, `react`, `react-dom`, `youtube-transcript`
- **Dev deps**: `electron`, `electron-builder`, `esbuild`, `vitest`
- **No LLM SDK deps**: Talks to LLMs via raw HTTP/fetch in `providers.cjs` — no OpenAI SDK, no LangChain
- **Total node_modules**: Standard Electron app footprint

### Others
- **Aider**: `litellm`, `tree-sitter`, `openai`, `anthropic`, `tiktoken`, `gitpython`
- **Cline/Roo**: `@anthropic-ai/sdk`, `openai`, `puppeteer`, `vscode` API
- **Continue**: `openai`, `@anthropic-ai/sdk`, `langchain` (some paths), `tree-sitter`
- **OpenHands**: `litellm`, `docker`, `fastapi`, `playwright`, `tree-sitter`
- **SWE-agent**: `openai`, `anthropic`, `docker`, `unidiff`

**Ket Code is unique** in having zero LLM SDK dependencies — it implements its own provider protocol layer, making it lighter and fully in control of request/response handling.

---

## 8. What Makes Ket Code Different

1. **Personal assistant, not just coder**: Study mode, routine tracking, cron jobs, voice input, alerts — it's a life OS that also codes
2. **Zero-telemetry network guard**: Blocks all outbound traffic except explicitly consented hosts; no analytics, no auto-update
3. **Local-first encrypted storage**: Keystore uses Electron's OS-level encryption; no cloud sync
4. **Dual-tier LLM architecture**: Local small model (Qwen4 IQ3_XXS via PolyStrata) for fast/private tasks + cloud frontier models for heavy lifting, with automatic routing
5. **Self-modifying capability**: Can edit its own source, run its own tests, and send itself to web AIs for review
6. **Ghost browser for web AI**: Hidden Electron windows at 1% opacity drive Gemini/ChatGPT/etc. programmatically
7. **Text protocol fallback**: Weak free models can still use tools via XML parsing — no function-calling API required
8. **Anti-fabrication breakers**: Multiple guard layers prevent the agent from lying about tool results or looping
9. **Overlay window**: Always-on-top popup for notifications/approvals even when the main window is hidden
10. **Patch-based development**: Each feature is a numbered patch with dedicated regression tests and SHA-256 baselined backups

---

## 9. Summary Matrix

```
                    Ket   Aider  Cline  Roo   Cont  OH    SWE
Standalone App       ✅     ❌     ❌     ❌     ❌    ✅     ❌
Agent Loop           ✅     ❌     ✅     ✅     ⚠️    ✅     ✅
Multi-Agent          ✅     ❌     ❌     ⚠️     ❌    ✅     ❌
Local LLM            ✅     ✅     ✅     ✅     ✅    ✅     ✅
Smart Routing         ✅     ❌     ❌     ❌     ❌    ❌     ❌
Desktop Control      ✅     ❌     ⚠️     ⚠️     ❌    ⚠️     ❌
Memory/Persistence   ✅     ❌     ❌     ❌     ❌    ⚠️     ❌
Self-Editing         ✅     ❌     ❌     ❌     ❌    ❌     ❌
Privacy-First        ✅     ⚠️     ⚠️     ⚠️     ⚠️    ✅     ✅
Beyond-Coding        ✅     ❌     ❌     ❌     ❌    ❌     ❌
Test Coverage        ✅     ✅     ✅     ✅     ✅    ✅     ✅
```

✅ = full support | ⚠️ = partial/limited | ❌ = not supported

</parameter>