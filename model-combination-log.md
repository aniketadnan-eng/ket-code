# KetCode model combination log

Date: 2026-12-18

## Setup used
- Chat role: local Qwen (`swift-qwen4-35b-a3b-gsq-rco-iq3_xxs`, `http://127.0.0.1:8080/v1`)
- Planner role: cloud planner (`planner`, `http://localhost:20128/v1`)
- Coder role: cloud coder (`coder`, `http://localhost:20128/v1`)
- Pipeline engine: v2
- Full access: true
- Subagents max: 1

## What worked well
- Cloud coder handled code questions, repo reads, real file edits, and debugging explanations quickly and accurately.
- Cloud coder fixed a temp file bug and verified it with `node`.
- Local Qwen handled simple chat, follow-up context, and long-term memory recall well.
- Planner produced plans when asked.

## What failed or was weak
- A hard concurrency task first routed to cloud coder but timed out at 45 seconds before the first token.
- After that timeout, KetCode fell back to local Qwen. Local Qwen then produced a messy explanation and loaded the `ket-code-patching` skill in a way that wandered.
- Tool tasks should not silently fall back to the weaker local model.

## Patches made
- `electron/engine/index.cjs`: cloud primary first-token timeout changed from 45s to 90s.
- `electron/engine/index.cjs`: local fallback is now disabled for tool tasks (`!hasTools`), so a failed cloud tool turn returns an error instead of a weak local answer.

## Best combination found
- Use local Qwen for chat, memory, and light follow-ups.
- Use cloud coder for all coding, debugging, file reads, edits, and shell checks.
- Use cloud planner for plans.
- Keep subagents max at 1 for this machine.
- Keep the cloud coder timeout at 90s for tool turns.
- Do not fall back to local Qwen for tool tasks.

## Still to watch
- Very long prompts can still make the cloud coder slow to start.
- The `ket-code-patching` skill is useful for Ket's own code, but should not be auto-loaded for unrelated projects.
- Local Qwen should stay limited to chat and memory, not complex edits.

## PolyStrata tuning for Qwen 4 (2026-12-19)
- Server: strata-poly.exe, model swift-qwen4-35b-a3b-gsq-rco-iq3_xxs, RTX 5060 8GB + Ryzen 9 8940HX, 32GB RAM.
- Host RAM pressure (avail < 3072 MiB soft floor) was releasing engine buffers during large prompts.
- Reduced --max-context from 131072 to 65536 to halve KV-cache memory and ease pressure.
- Result: strata-poly working set ~10.3 GB (down from ~13.2 GB); health ok; max_context 65536.
- Verified OpenAI tool calling still works after restart.
- Qwen 4 verified capable of tool calling; can serve as the sole model if cloud roles are pointed at local qwen.
- Backup: C:/Users/Aniket/Desktop/ket-patch-backups/polystrata-config-*.json
