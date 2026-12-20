// Benchmark local model: token speed, reasoning on/off
// Usage: node bench-api.mjs [url] [model]
const endpointUrl = process.argv[2] || process.env.KET_BENCH_URL || 'http://127.0.0.1:8080/v1/chat/completions';
const modelName = process.argv[3] || process.env.KET_BENCH_MODEL || 'qwen4-35b';

async function ask(label, body) {
  const t0 = Date.now();
  try {
    const res = await fetch(endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    const j = await res.json();
    const dt = (Date.now() - t0) / 1000;
    const msg = j.choices?.[0]?.message || {};
    const content = String(msg.content || '');
    const reasoning = String(msg.reasoning_content || msg.reasoning || '');
    const usage = j.usage || {};
    const ct = usage.completion_tokens || 0;
    console.log(`${label}: ${dt.toFixed(2)}s | completion_tokens=${ct} | tok/s=${ct ? (ct / dt).toFixed(1) : '?'} | content_chars=${content.length} | reasoning_chars=${reasoning.length}`);
    if (content) console.log(`  answer preview: ${content.slice(0, 120).replace(/\n/g, ' ')}`);
  } catch (e) {
    console.log(`${label}: FAILED - ${e.message}`);
  }
}

const prompt = { role: 'user', content: 'Write a 300-word explanation of how HTTP works, in plain language.' };

await ask('reasoning ON  (default)', { model: modelName, messages: [prompt], max_tokens: 1024 });
await ask('reasoning OFF (chat_template_kwargs)', { model: modelName, messages: [prompt], max_tokens: 1024, chat_template_kwargs: { enable_thinking: false } });
await ask('reasoning OFF (reasoning_effort)', { model: modelName, messages: [prompt], max_tokens: 1024, reasoning_effort: 'none' });
