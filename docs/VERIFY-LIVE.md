# Live Verification Checklist (Windows)

These checks require a real Windows desktop environment, Electron shell, and live local/cloud models. They were **not run** inside this headless web workspace.

- [ ] **1. Electron launch & Settings**: Launch the packaged Electron app on Windows (`npm run electron:start`), open **Settings → Models**, confirm **Hybrid strategy** defaults to **Auto**, switch between `auto` / `cloud-first` / `local-first`, and confirm persistence across restarts.
- [ ] **2. Local Qwen (`35B-A3B`) prompt cache & speed**: Point Local at your local `llama.cpp`/PolyStrata server on `:8080`, send two coding turns in the same workspace, and verify `prompt_prefix` hashes match and `cache_prompt: true` hits server KV cache.
- [ ] **3. OmniRoute Cloud routing & `responseModel`**: Point Cloud/Coder at OmniRoute (`http://localhost:20128/v1`), send a coding turn and a vague first message in **Auto**, verify both route to Cloud and Activity displays the returned `responseModel`.
- [ ] **4. Cloud outage & circuit breaker**: Stop OmniRoute (or trigger 429/500), confirm retries honor backoff/`Retry-After`, confirm the 3rd failure opens the circuit breaker and displays `"Cloud unavailable, using Local"`, and confirm Local continues without dropping prior tool history.
- [ ] **5. Windows `taskkill` on Stop/Timeout**: Run a long-running child process via `run_command` (e.g., `node -e "setInterval(()=>{},1000)"`), click **Stop** (and also test `timeout_ms: 2000`), and confirm the entire child process tree terminates cleanly.
- [ ] **6. Live 20-task eval comparison**: Run `node eval/run.mjs --mode local --config my-models.json`, `--mode cloud`, and `--mode hybrid` against real models, compare pass rates/tokens/latency in `eval/results/`, and only then tune `agent.localTools` or `LOCAL_SKILLS_CATALOG_CHARS`.
