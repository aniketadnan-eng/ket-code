// Benchmark local model: token speed, reasoning on/off
const URL = process.argv[2] || 'http://127.0.0.1:8080/v1/chat/completions';

async function ask(label, body) {
  const t0 = Date.now();
  try {
    const res = await fetch(URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    const j = await res.json();
    const dt = (Date.now() - t0) / 1000;
    const msg = j.choices?.[0]?.message || {};
    const content = (msg.content || '').length;
    const reasoning = (msg.reasoning_content || msg.reasoning || '').length;
    const usage = j.usage || {};
    const ct = usage.completion_tokens || 0;
    console.log(`${label}: ${dt.toFixed(2)}s | completion_tokens=${ct} | tok/s=${ct ? (ct / dt).toFixed(1) : '?'} | content_chars=${content} | reasoning_chars=${reasoning}`);
    if (content) console.log(`  answer preview: ${content.slice(0, 120).replace(/\n/g, ' ')}`);
  } catch (e) {
    console.log(`${label}: FAILED - ${e.message}`);
  }
}

const prompt = { role: 'user', content: 'Write a 300-word explanation of how HTTP works, in plain language.' };

await ask('reasoning ON  (default)', { model: 'qwen4-35b', messages: [prompt], max_tokens: 1024 });
await ask('reasoning OFF (chat_template_kwargs)', { model: 'qwen4-35b', messages: [prompt], max_tokens: 1024, chat_template_kwargs: { enable_thinking: false } });
await ask('reasoning OFF (reasoning_effort)', { model: 'qwen4-35b', messages: [prompt], max_tokens: 1024, reasoning_effort: 'none' });