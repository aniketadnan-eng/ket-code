# Ket Code vs Open-Source Coding Agents — Comparison Matrix

Generated: 2026-12-19 | Ket Code V5.14.13 (Electron)

## Scoring Legend
- ✅ **Better** — Ket has a clear architectural advantage
- ⚖️ **Parity** — Comparable capability, different implementation
- ❌ **Worse** — Competitor has a clear advantage
- 🔶 **Different** — Not directly comparable (different design goals)

---

## 1. Architecture

| Dimension | Ket Code | OpenHands | SWE-agent | Aider | Continue.dev | Cline |
|-----------|----------|-----------|-----------|-------|-------------|-------|
| Runtime | Electron monolith | Python microservices | Python CLI | Python CLI | VS Code extension | VS Code extension |
| Agent loop | Decider→Instructor→Worker pipeline | Reasoning→Action→Observation | ReAct with ACI | Chat→RepoMap→Edit→Lint | Context provider→LLM→Apply | Plan/Act state machine |
| Engine abstraction | `engine/` v2 (core-loop, router, tiers) | Software Agent SDK | SWE-ReX | Direct LLM calls | Extension host | Direct LLM calls |
| Local-first | ✅ PolyStrata on :8080 | ❌ Cloud-first | ❌ Cloud-first | ⚖️ Ollama supported | ⚖️ Ollama supported | ⚖️ Ollama supported |
| Process model | Single Electron process | Multi-container | Single process | Single process | Extension host | Extension host |

**Verdict:** ⚖️ Parity overall. Ket's local-first PolyStrata integration is unique. OpenHands' microservice architecture scales better for teams. Aider/Cline are lighter weight.

---

## 2. Tool Use

| Dimension | Ket Code | OpenHands | SWE-agent | Aider | Continue.dev | Cline |
|-----------|----------|-----------|-----------|-------|-------------|-------|
| File read/write | ✅ edit_file, read_file, write_file | ✅ | ✅ (ACI editor) | ✅ SEARCH/REPLACE | ✅ | ✅ |
| Shell execution | ✅ run_command (permission-gated) | ✅ Docker-sandboxed | ✅ Containerized | ✅ | ✅ Terminal | ✅ Terminal |
| Browser/desktop | ✅ computer_use (native Windows) | ✅ Playwright | ❌ | ❌ | ❌ | ✅ Puppeteer |
| Web search/consult | ✅ web_consult (multi-provider) | ✅ | ❌ | ❌ | ✅ Context providers | ✅ |
| Sub-agents | ✅ spawn_subagents (parallel, bounded depth=1) | ✅ | ❌ | ❌ (Architect/Editor only) | ❌ | ✅ Task decomposition |
| MCP support | ⚖️ Partial (mcp.cjs exists) | ✅ Full | ❌ | ❌ | ✅ Full | ✅ Full |
| Skill/plugin system | ✅ bundled-skills + load_skill | ✅ Custom agents/tools | ✅ Custom ACIs | ❌ | ✅ Extensions | ✅ MCP servers |
| Text fallback protocol | ✅ <tool> XML for cheap models | ❌ | ❌ | ❌ | ✅ XML tool calling | ❌ |
| Tool permission classes | ✅ read/write/dangerous tiers | ⚖️ Security policies | ⚖️ Environment perms | ❌ | ✅ Permission policies | ✅ Approval gates |

**Verdict:** ✅ Better than most. Ket's combination of native desktop control (computer_use), parallel sub-agents, multi-provider web consult, and text-fallback for cheap models is unmatched. Only gap is partial MCP support vs OpenHands/Cline/Continue.

---

## 3. Safety Mechanisms

| Dimension | Ket Code | OpenHands | SWE-agent | Aider | Continue.dev | Cline |
|-----------|----------|-----------|-----------|-------|-------------|-------|
| Approval gates | ✅ plan/ask/auto modes | ⚖️ Configurable | ❌ Auto | ❌ Auto | ⚖️ Policy-based | ✅ Click-to-approve |
| Repetition breaker | ✅ RepetitionBreaker (stream-level) | ❌ | ❌ | ❌ | ❌ | ❌ |
| Duplicate call blocker | ✅ DuplicateCallBreaker (3rd identical blocked) | ❌ | ❌ | ❌ | ❌ | ❌ |
| Atomic self-edit + rollback | ✅ selfedit.cjs (snapshot→verify→rollback) | ⚖️ Git/workspace | ⚖️ Patch-based | ✅ Git commits | ❌ | ✅ Checkpoint restore |
| Checkpoint system | ✅ checkpoint.cjs + checkpoints.cjs | ❌ | ❌ | ✅ Git | ❌ | ✅ Diff checkpoints |
| Network guard | ✅ Boot-time loopback-only, counts violations | ❌ | ❌ | ❌ | ❌ | ❌ |
| Post-tool verification | ✅ node --check + tests after edits | ❌ | ✅ Syntax validation | ✅ Lint/test | ❌ | ❌ |
| Critic/review pass | ✅ engine/critic.cjs | ❌ | ❌ | ❌ | ❌ | ❌ |
| Escalation to frontier | ✅ escalation.cjs (stall detection + web AI) | ❌ | ❌ | ❌ | ❌ | ❌ |
| Alert store | ✅ alerts.cjs | ❌ | ❌ | ❌ | ❌ | ❌ |

**Verdict:** ✅ Significantly better. Ket has the deepest safety stack of any agent here. Stream-level breakers, atomic self-edit with verify-or-rollback, network guard at boot, critic passes, and automatic escalation are all unique. Cline's checkpoints are comparable but lack automated verification.

---

## 4. UX Patterns

| Dimension | Ket Code | OpenHands | SWE-agent | Aider | Continue.dev | Cline |
|-----------|----------|-----------|-----------|-------|-------------|-------|
| Interface | Electron GUI + CLI | Web UI (Agent Canvas) | CLI trajectories | Terminal | IDE panel | IDE sidebar |
| Streaming tokens | ✅ stream-batcher.mjs | ✅ | ❌ | ❌ | ✅ | ✅ |
| Thinking indicator | ✅ | ✅ | ❌ | ❌ | ✅ | ✅ |
| Tool call cards | ✅ TierPill + ToolTimeline | ✅ | Text log | Text output | Inline diffs | Diff views |
| Diff visualization | ✅ DiffCard.jsx | ✅ | Patch output | Git diff | Inline | Side-by-side |
| Undo toasts | ✅ | ❌ | ❌ | git undo | ❌ | Checkpoint revert |
| AHA reasoning board | ✅ ahaboard.cjs (unique) | ❌ | ❌ | ❌ | ❌ | ❌ |
| Multi-mode apps | ✅ Code/Study/Talk/Routine | ❌ Code only | ❌ Code only | ❌ Code only | ❌ Code only | ❌ Code only |
| Voice input | ✅ voice.js + stt-worker.mjs | ❌ | ❌ | ❌ | ❌ | ❌ |
| Session isolation | ✅ session-state.mjs | ✅ Conversations | ❌ | Per-repo | Per-workspace | Per-task |

**Verdict:** ✅ Better for personal use. The AHA board, multi-mode apps (Code/Study/Routine/Talk), voice input, and dedicated Electron GUI give Ket a richer personal experience. But Continue/Cline win for developers who want to stay inside their IDE. OpenHands wins for team dashboards.

---

## 5. Extensibility

| Dimension | Ket Code | OpenHands | SWE-agent | Aider | Continue.dev | Cline |
|-----------|----------|-----------|-----------|-------|-------------|-------|
| Skills/plugins | ✅ bundled-skills + load_skill | ✅ Custom agents | ✅ Custom ACIs | ❌ | ✅ Extensions | ✅ MCP |
| Custom tools | ✅ tools.cjs registry | ✅ Tool definitions | ✅ ACI tools | ❌ | ✅ Tool API | ✅ MCP tools |
| Model routing | ✅ providers.cjs + tiers.cjs | ✅ LiteLLM | ✅ Model config | ✅ Model config | ✅ Provider config | ✅ Provider config |
| Self-improvement | ✅ selfimprove.cjs + orchestrator | ❌ | ❌ | ❌ | ❌ | ❌ |
| Memory/persistence | ✅ memory_write + profile injection | ⚖️ Event history | ❌ | ❌ | ⚖️ Context providers | ❌ |
| Repo map | ✅ repomap.cjs | ❌ | ✅ File viewer | ✅ Core feature | ✅ Context | ✅ .clinerules |

**Verdict:** ⚖️ Parity. Ket's skill system and self-improvement loop are unique strengths. But MCP support (OpenHands, Continue, Cline) is a more standardized extensibility model that Ket only partially implements.

---

## 6. LLM Provider Support

| Dimension | Ket Code | OpenHands | SWE-agent | Aider | Continue.dev | Cline |
|-----------|----------|-----------|-----------|-------|-------------|-------|
| Cloud APIs | ✅ (providers.cjs) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Local models | ✅ PolyStrata :8080 native | ⚖️ Ollama | ⚖️ Ollama | ⚖️ Ollama | ⚖️ Ollama | ⚖️ Ollama |
| Free web pool | ✅ webpool.cjs (unique) | ❌ | ❌ | ❌ | ❌ | ❌ |
| Tiered routing | ✅ tiers.cjs (local/planner/cloud) | ❌ | ❌ | ✅ Architect/Editor | ❌ | ❌ |
| Cheap model fallback | ✅ XML text protocol | ❌ | ❌ | ❌ | ✅ XML tools | ❌ |
| Vision support | ✅ adapters.cjs supportsVision | ✅ | ❌ | ❌ | ✅ | ✅ |

**Verdict:** ✅ Better for local/hybrid. PolyStrata native integration, free web pool, tiered routing (local for planning, cloud for coding), and XML fallback for cheap models make Ket uniquely suited for offline/hybrid use. Others have broader cloud provider coverage.

---

## Summary Scorecard

| Dimension | Ket vs OpenHands | Ket vs SWE-agent | Ket vs Aider | Ket vs Continue | Ket vs Cline |
|-----------|-----------------|------------------|--------------|-----------------|--------------|
| Architecture | ⚖️ | ✅ | ⚖️ | ⚖️ | ⚖️ |
| Tool Use | ✅ | ✅ | ✅ | ✅ | ✅ |
| Safety | ✅ | ✅ | ✅ | ✅ | ✅ |
| UX | 🔶 | ✅ | ✅ | 🔶 | 🔶 |
| Extensibility | ⚖️ | ✅ | ✅ | ⚖️ | ❌ |
| LLM Providers | ✅ | ✅ | ✅ | ⚖️ | ⚖️ |
| **Overall** | **✅** | **✅** | **✅** | **⚖️** | **⚖️** |

</content>