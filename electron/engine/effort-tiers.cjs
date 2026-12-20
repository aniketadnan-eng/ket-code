'use strict';

/**
 * Smart effort-tier routing for the coding loop.
 *
 * Rather than hand-tuning temperature / max_tokens / reasoning budget per call,
 * the engine picks one of four named tiers. Each tier is a *profile*; the exact
 * request fields are then projected onto whatever the target provider actually
 * supports (provider-gated). The hard rule: we never emit `temperature: 0`
 * (it kills weak-model diversity and the spec forbids it), and we only emit
 * fields the provider understands.
 *
 * Tiers (from the harness spec):
 *   fast  -> reasoning_effort none,  max_tokens 2048-4096, temp 0.7, top_p 0.8, top_k 20, presence_penalty 1.5
 *   edit  -> reasoning_effort low,   budget 512,  max_tokens 4096
 *   debug -> reasoning_effort xhigh, budget 1536, max_tokens 8192
 *   deep  -> reasoning_effort xhigh, budget 3072-4096, max_tokens 8192-12288
 */

const TIERS = {
  fast: {
    label: 'fast',
    reasoningEffort: 'none',
    reasoningBudget: 0,
    maxTokens: 4096,
    temperature: 0.7,
    topP: 0.8,
    topK: 20,
    presencePenalty: 1.5,
  },
  edit: {
    label: 'edit',
    reasoningEffort: 'low',
    reasoningBudget: 512,
    maxTokens: 4096,
    temperature: 0.6,
    topP: 0.9,
    topK: 0,
    presencePenalty: 0,
  },
  debug: {
    label: 'debug',
    reasoningEffort: 'xhigh',
    reasoningBudget: 1536,
    maxTokens: 8192,
    temperature: 0.5,
    topP: 0.95,
    topK: 0,
    presencePenalty: 0,
  },
  deep: {
    label: 'deep',
    reasoningEffort: 'xhigh',
    reasoningBudget: 4096,
    maxTokens: 12288,
    temperature: 0.4,
    topP: 1.0,
    topK: 0,
    presencePenalty: 0,
  },
};

// Which request fields each provider accepts. Fields not in the set are dropped.
const PROVIDER_CAPS = {
  openai: { reasoningEffort: true, reasoningBudget: false, temperature: true, topP: true, topK: false, presencePenalty: true, thinking: false },
  anthropic: { reasoningEffort: false, reasoningBudget: true, temperature: true, topP: true, topK: false, presencePenalty: true, thinking: true },
  gemini: { reasoningEffort: true, reasoningBudget: true, temperature: true, topP: true, topK: true, presencePenalty: true, thinking: false },
  grok: { reasoningEffort: true, reasoningBudget: false, temperature: true, topP: true, topK: false, presencePenalty: true, thinking: false },
  deepseek: { reasoningEffort: true, reasoningBudget: false, temperature: true, topP: true, topK: false, presencePenalty: false, thinking: false },
  openrouter: { reasoningEffort: true, reasoningBudget: false, temperature: true, topP: true, topK: false, presencePenalty: true, thinking: false },
  ollama: { reasoningEffort: false, reasoningBudget: false, temperature: true, topP: false, topK: false, presencePenalty: false, thinking: false },
  lmstudio: { reasoningEffort: false, reasoningBudget: false, temperature: true, topP: false, topK: false, presencePenalty: false, thinking: false },
  vllm: { reasoningEffort: false, reasoningBudget: false, temperature: true, topP: false, topK: false, presencePenalty: false, thinking: false },
};

// Decide which provider a model name belongs to. `provider` (if supplied by
// config) wins; otherwise we sniff the name.
function detectProvider(coderModelName, provider) {
  const p = (provider || '').toString().toLowerCase();
  if (PROVIDER_CAPS[p]) return p;
  const n = (coderModelName || '').toString().toLowerCase();
  if (/\b(gpt|o1|o3|o4|chatgpt)\b/.test(n) || p === 'openai') return 'openai';
  if (/\b(claude|anthropic|sonnet|opus|haiku)\b/.test(n)) return 'anthropic';
  if (/\b(gemini|gemma)\b/.test(n)) return 'gemini';
  if (/\b(grok|xai)\b/.test(n)) return 'grok';
  if (/\b(deepseek)\b/.test(n)) return 'deepseek';
  if (p === 'openrouter' || /\b(openrouter)\b/.test(n)) return 'openrouter';
  if (/\b(ollama|llama|mistral|qwen|phi|gemma|local|tiny|mini|small|1b|3b|7b)\b/.test(n)) return 'ollama';
  if (p === 'lmstudio') return 'lmstudio';
  if (p === 'vllm') return 'vllm';
  return p || 'openai';
}

function getCaps(provider) {
  return PROVIDER_CAPS[provider] || PROVIDER_CAPS.openai;
}

/**
 * Project a tier profile onto provider-supported fields.
 * @param {string} tierName  one of fast|edit|debug|deep
 * @param {object} [opts]
 * @param {string} [opts.provider]            config-provided provider id
 * @param {string} [opts.coderModelName]      model name (for sniffing)
 * @param {object} [opts.overrides]           caller overrides merged last
 * @returns {{provider:string, tier:string, params:object}}
 */
function buildTierParams(tierName, opts = {}) {
  const tier = TIERS[tierName] || TIERS.fast;
  const provider = detectProvider(opts.coderModelName, opts.provider);
  const caps = getCaps(provider);
  const params = {};

  params.max_tokens = Number(tier.maxTokens) > 0 ? Number(tier.maxTokens) : 4096;

  // Never temperature: 0.
  if (caps.temperature && tier.temperature != null && Number(tier.temperature) !== 0) {
    params.temperature = Number(tier.temperature);
  }
  if (caps.topP && tier.topP != null) params.top_p = Number(tier.topP);
  if (caps.topK && tier.topK != null && Number(tier.topK) > 0) params.top_k = Number(tier.topK);
  if (caps.presencePenalty && tier.presencePenalty != null && Number(tier.presencePenalty) !== 0) {
    params.presence_penalty = Number(tier.presencePenalty);
  }

  // Reasoning: only emit when the provider supports it and the tier asks for it.
  if (caps.reasoningEffort && tier.reasoningEffort && tier.reasoningEffort !== 'none') {
    params.reasoning_effort = tier.reasoningEffort;
  }
  if (caps.reasoningBudget && tier.reasoningBudget && Number(tier.reasoningBudget) > 0) {
    if (caps.thinking) {
      // Anthropic expresses reasoning as an explicit thinking block.
      params.thinking = { type: 'enabled', budget_tokens: Number(tier.reasoningBudget) };
    } else {
      // Gemini-style explicit budget field.
      params.reasoning_budget_tokens = Number(tier.reasoningBudget);
    }
  }

  if (opts.overrides && typeof opts.overrides === 'object') {
    Object.assign(params, opts.overrides);
    // Guarantee the no-temp:0 invariant even under overrides.
    if (params.temperature === 0) delete params.temperature;
  }

  return { provider, tier: tier.label, params };
}

// Map a high-level signal to a tier name.
function routeEffort(signal) {
  const s = (signal || '').toString().toLowerCase();
  if (/(edit|editing|refactor|format|rename)/.test(s)) return 'edit';
  if (/(debug|fix|error|failing|test|flaky|broken)/.test(s)) return 'debug';
  if (/(deep|research|architect|plan|design|analyze|investigate)/.test(s)) return 'deep';
  if (/(fast|quick|chat|trivial|simple|draft)/.test(s)) return 'fast';
  return 'fast';
}

module.exports = {
  TIERS,
  PROVIDER_CAPS,
  detectProvider,
  buildTierParams,
  routeEffort,
};
