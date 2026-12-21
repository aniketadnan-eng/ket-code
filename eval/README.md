# Ket Code Eval Harness

20 small, self-contained fixture tasks under `eval/tasks/` covering editing, debugging, search, config updates, stale-file guards, long command output, and multi-turn follow-ups.

## Run in mock mode (no network, no models)

```bash
node eval/run.mjs --mock
```

This runs all 20 tasks through the real `runTurn` engine and tool gateway in temporary copies, verifies each task's check, prints a summary table, and writes JSON under `eval/results/<timestamp>.json`.

## Run against real models

Create a local JSON file (do **not** commit real API keys):

```json
{
  "local": {
    "name": "Local Qwen",
    "url": "http://127.0.0.1:8080/v1/chat/completions",
    "model": "qwen3.5-35b-a3b",
    "local": true
  },
  "cloud": {
    "name": "OmniRoute",
    "url": "http://127.0.0.1:20128/v1/chat/completions",
    "model": "qwen3.8-27b",
    "apiKey": "",
    "local": false
  }
}
```

Then run:

```bash
node eval/run.mjs --mode hybrid --config my-models.json
node eval/run.mjs --mode local  --config my-models.json
node eval/run.mjs --mode cloud  --config my-models.json
```

Use `--only <substring>` to run a single task while tuning. Do not tune `agent.localTools` or `LOCAL_SKILLS_CATALOG_CHARS` based on mock runs—measure against real models first.
