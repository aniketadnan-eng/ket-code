'use strict';
// Standalone verification for the new harness modules (no vitest in sandbox).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const hashline = require('../electron/engine/hashline.cjs');
const tiers = require('../electron/engine/effort-tiers.cjs');

let pass = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  pass += 1;
  console.log('  pass:', name);
}

// ---- hashline: anchorHash stable + 8 hex ----
const h1 = hashline.anchorHash('const x = 1;');
const h2 = hashline.anchorHash('const x = 1;');
ok('anchorHash deterministic', h1 === h2 && /^[0-9a-f]{8}$/.test(h1));
ok('anchorHash trims trailing ws', hashline.anchorHash('foo   ') === hashline.anchorHash('foo'));
ok('anchorHash differs on content', hashline.anchorHash('foo') !== hashline.anchorHash('bar'));

// ---- parseAnchor ----
ok('parseAnchor valid', JSON.stringify(hashline.parseAnchor('12:ab12cd34')) === JSON.stringify({ line: 12, hash: 'ab12cd34' }));
ok('parseAnchor rejects junk', hashline.parseAnchor('nope') === null);
ok('parseAnchor rejects 4-hex', hashline.parseAnchor('1:abcd') === null);

// ---- applyHashEdits: simple replace, windowStart 1 ----
const lines = ['function f() {', '  return 1;', '}', ''].slice(0, 3); // no trailing
const a1 = hashline.anchorHash(lines[1]); // '  return 1;'
const r1 = hashline.applyHashEdits(lines, [{ anchor: `2:${a1}`, old: '  return 1;', new: '  return 2;' }], { windowStart: 1 });
ok('apply ok', r1.ok === true && r1.applied === 1);
ok('apply replaced line', r1.lines[1] === '  return 2;');

// ---- applyHashEdits: stale hash rejected atomically (no partial write) ----
const r2 = hashline.applyHashEdits(lines, [
  { anchor: `2:${'deadbeef'}`, old: '  return 1;', new: '  return 9;' },
  { anchor: `1:${hashline.anchorHash(lines[0])}`, old: 'function f() {', new: 'function f(x) {' },
], { windowStart: 1 });
ok('stale batch rejected', r2.ok === false && r2.rejected === true);
ok('stale batch no partial', r2.lines === lines && r2.lines[0] === 'function f() {');
ok('stale reports detail', Array.isArray(r2.stale) && r2.stale[0].reason === 'stale-hash');

// ---- applyHashEdits: bottom-up multi-edit ----
const bl = ['a', 'b', 'c', 'd', 'e'];
const edits = [
  { anchor: `5:${hashline.anchorHash('e')}`, old: 'e', new: 'E1\nE2' },
  { anchor: `2:${hashline.anchorHash('b')}`, old: 'b', new: 'B' },
];
const r3 = hashline.applyHashEdits(bl, edits, { windowStart: 1 });
ok('bottom-up applied 2', r3.ok && r3.applied === 2);
ok('bottom-up correct', r3.lines.join(',') === 'a,B,c,d,E1,E2');

// ---- withLineAnchors round-trips via parseAnchor ----
const wa = hashline.withLineAnchors('line one\nline two', 1);
ok('withLineAnchors format', wa.text.startsWith('{1:') && wa.text.includes('{2:'));
ok('withLineAnchors anchored line matches', hashline.parseAnchor(wa.text.split('\n')[0].match(/^\{(\d+:[0-9a-f]{8})\}/)[1]).hash === hashline.anchorHash('line one'));

// ---- executeHashEdits end-to-end on a temp file ----
const tf = path.join(os.tmpdir(), `hk-${Date.now()}.txt`);
fs.writeFileSync(tf, 'alpha\nbeta\ngamma\n', 'utf8');
const fileLines = ['alpha', 'beta', 'gamma'];
const ex = hashline.executeHashEdits(tf, {
  edits: [{ anchor: `2:${hashline.anchorHash('beta')}`, old: 'beta', new: 'BETA' }],
  windowStart: 1,
});
ok('execute ok', ex.ok === true && ex.applied === 1);
ok('execute wrote', fs.readFileSync(tf, 'utf8') === 'alpha\nBETA\ngamma\n');
fs.unlinkSync(tf);

// ---- effort-tiers: provider gating ----
const gFast = tiers.buildTierParams('fast', { provider: 'gemini', coderModelName: 'gemini-2.0' });
ok('gemini fast has top_k', gFast.params.top_k === 20);
ok('gemini fast has reasoning none? omitted', gFast.params.reasoning_effort === undefined);
ok('gemini never temp 0', gFast.params.temperature === 0.7);

const oFast = tiers.buildTierParams('fast', { provider: 'openai', coderModelName: 'gpt-4o' });
ok('openai fast no top_k', oFast.params.top_k === undefined);
ok('openai fast has temp', oFast.params.temperature === 0.7);

const aDebug = tiers.buildTierParams('debug', { provider: 'anthropic', coderModelName: 'claude-3-opus' });
ok('anthropic debug uses thinking', aDebug.params.thinking && aDebug.params.thinking.budget_tokens === 1536);
ok('anthropic debug no reasoning_effort', aDebug.params.reasoning_effort === undefined);

const gDeep = tiers.buildTierParams('deep', { provider: 'gemini', coderModelName: 'gemini-2.0' });
ok('gemini deep budget tokens', gDeep.params.reasoning_budget_tokens === 4096);
ok('gemini deep max_tokens', gDeep.params.max_tokens === 12288);

const oEdit = tiers.buildTierParams('edit', { provider: 'openai', coderModelName: 'gpt-4o' });
ok('edit low effort', oEdit.params.reasoning_effort === 'low');

// ---- no temp:0 even under override ----
const ov = tiers.buildTierParams('deep', { provider: 'openai', coderModelName: 'gpt-4o', overrides: { temperature: 0 } });
ok('override temp 0 dropped', ov.params.temperature === undefined);

// ---- routeEffort ----
ok('route debug', tiers.routeEffort('fix the failing test') === 'debug');
ok('route edit', tiers.routeEffort('rename symbol') === 'edit');
ok('route deep', tiers.routeEffort('research architecture') === 'deep');
ok('route fast default', tiers.routeEffort('hi') === 'fast');

// ---- detectProvider ----
ok('detect claude', tiers.detectProvider('claude-3-7-sonnet', null) === 'anthropic');
ok('detect gemini', tiers.detectProvider('gemini-2.0-flash', null) === 'gemini');
ok('detect local', tiers.detectProvider('qwen2.5-7b', null) === 'ollama');
ok('provider arg wins', tiers.detectProvider('gpt', 'gemini') === 'gemini');

console.log(`\nALL ${pass} CHECKS PASSED`);
