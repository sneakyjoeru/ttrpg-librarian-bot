// Test: LLM tier order (owner 2026-12-15: "Librarian = brain resident gpu
// model by default, then deepseek/openrouter api, then local."). The chain
// lives in src/services/llmChain.js and is shared by rag.js and
// youtubeSummary.js. Gemini stays decision-model-only (antispam / newbie
// scanner verdicts) and never appears as a general LLM tier.
//
// Offline: reads the source, no Discord login. Run inside the container:
//   docker exec librarian-bot node tests/test_llm_fallback_order.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const chainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'llmChain.js'), 'utf8');
const ragSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'rag.js'), 'utf8');
const ytsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'youtubeSummary.js'), 'utf8');
const cfgSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'config.js'), 'utf8');

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log(`  \u2713 ${name}`); }
    catch (e) { console.error(`  \u2717 ${name}: ${e.message}`); failed++; }
}

test('llmChain order: resident GPU → DeepSeek → OpenRouter → local Ollama', () => {
    const brain = chainSrc.indexOf('BRAIN_LLM_API_URL');
    const ds = chainSrc.indexOf('DEEPSEEK_API_URL');
    const or = chainSrc.indexOf('OPENROUTER_API_URL');
    const ol = chainSrc.indexOf('OLLAMA_URL');
    assert.ok(brain > 0 && ds > 0 && or > 0 && ol > 0, 'all four tiers present');
    assert.ok(brain < ds, 'resident GPU before DeepSeek');
    assert.ok(ds < or, 'DeepSeek before OpenRouter');
    assert.ok(or < ol, 'OpenRouter before local Ollama');
});

test('cloud tiers are quota-gated; resident tier is not', () => {
    // DeepSeek/OpenRouter calls sit behind `cloud &&` (quotaDecision.allowed).
    const dsGate = chainSrc.indexOf('if (cloud && deepseekApiKey)');
    const orGate = chainSrc.indexOf('if (cloud && openrouterApiKey)');
    assert.ok(dsGate > 0 && orGate > 0, 'cloud tiers gated by quota');
    const brainBlock = chainSrc.indexOf('if (BRAIN_LLM_API_URL) {');
    assert.ok(brainBlock > 0 && brainBlock < dsGate, 'resident tier not quota-gated');
});

test('rag.js and youtubeSummary.js both go through the shared chain', () => {
    assert.ok(/askLLM\(/.test(ragSrc), 'rag.js calls askLLM');
    assert.ok(/askLLM\(/.test(ytsSrc), 'youtubeSummary.js calls askLLM');
    assert.ok(!/GEMINI_API_URL/.test(ragSrc), 'RAG path must not call Gemini');
    assert.ok(!/GEMINI_API_URL/.test(ytsSrc), 'summary path must not call Gemini');
    assert.ok(!/GEMINI_API_URL/.test(chainSrc), 'chain must not call Gemini');
});

test('no key literal is committed', () => {
    assert.ok(!/sk-or-v1-[0-9a-f]{20,}/.test(cfgSrc + chainSrc + ragSrc + ytsSrc));
    assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(cfgSrc + chainSrc + ragSrc + ytsSrc));
});

test('resident endpoint is env-driven with an empty default (no host literal)', () => {
    assert.ok(/const BRAIN_LLM_API_URL = process\.env\.BRAIN_LLM_API_URL \|\| '';/.test(cfgSrc),
        'BRAIN_LLM_API_URL must default to empty (set by the deploy env)');
    assert.ok(/const OPENROUTER_API_URL = process\.env\.OPENROUTER_API_URL \|\| 'https:\/\/openrouter\.ai/.test(cfgSrc),
        'OpenRouter default is the public API endpoint');
});

console.log(`\n=== ${passed}/${passed + failed} passed ===`);
process.exit(failed === 0 ? 0 : 1);
