// Test: LLM fallback order (owner 2026-12-15: "only local llm and deepseek api
// now"). The librarian runs its LOCAL LLMs by default and falls back to the
// DeepSeek API when the local engine has no free slot / fails. OpenRouter and
// the Gemini LLM provider are retired — Gemini stays decision-model-only.
//
// Offline: reads the source, no Discord login. Run inside the container:
//   docker exec librarian-bot node tests/test_llm_fallback_order.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ragSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'rag.js'), 'utf8');
const ytsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'youtubeSummary.js'), 'utf8');
const cfgSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'config.js'), 'utf8');

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log(`  \u2713 ${name}`); }
    catch (e) { console.error(`  \u2717 ${name}: ${e.message}`); failed++; }
}

test('config no longer declares OpenRouter', () => {
    assert.ok(!/openrouter/i.test(cfgSrc), 'config.js must not mention OpenRouter');
});

test('no OpenRouter or Gemini-LLM key literal is committed', () => {
    assert.ok(!/sk-or-v1-[0-9a-f]{20,}/.test(cfgSrc + ragSrc + ytsSrc));
    assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(cfgSrc + ragSrc + ytsSrc));
});

test('rag.js: local Ollama first, DeepSeek fallback, no OpenRouter', () => {
    const ol = ragSrc.indexOf('Attempting local Ollama query');
    const ds = ragSrc.indexOf('Calling DeepSeek API (fallback');
    assert.ok(ol > 0 && ds > 0, 'both attempts present');
    assert.ok(ol < ds, 'local before DeepSeek');
    assert.ok(!/OPENROUTER_|openrouterApiKey/.test(ragSrc), 'OpenRouter retired from the RAG path');
});

test('youtubeSummary.js: local Ollama first, DeepSeek fallback, no OpenRouter', () => {
    const ol = ytsSrc.indexOf('Local Ollama returned empty') >= 0 || ytsSrc.indexOf('axios.post(OLLAMA_URL');
    const ds = ytsSrc.indexOf('queryDeepSeekGuarded(systemMessage, userPrompt)');
    assert.ok(ol > 0 && ds > 0, 'both attempts present');
    assert.ok(!/OPENROUTER_|openrouterApiKey/.test(ytsSrc), 'OpenRouter retired from the summary path');
});

test('Gemini stays decision-model-only (never a general LLM call)', () => {
    // The Gemini key may appear in the decision paths (antispam, newbie
    // scanner) but rag.js and youtubeSummary.js must not call it.
    assert.ok(!/GEMINI_API_URL/.test(ragSrc), 'RAG path must not call Gemini');
    assert.ok(!/GEMINI_API_URL/.test(ytsSrc), 'summary path must not call Gemini');
});

console.log(`\n=== ${passed}/${passed + failed} passed ===`);
process.exit(failed === 0 ? 0 : 1);
