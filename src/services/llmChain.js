// llmChain.js — the librarian's LLM tier order (owner 2026-12-15):
// "Librarian = brain resident gpu model by default, then deepseek/openrouter
// api, then local."
//
//   1. resident GPU engine (OpenAI-compatible endpoint, BRAIN_LLM_API_URL;
//      empty = tier disabled) — the owner's own hardware, no API cost, so it
//      is NOT quota-gated. A 503/timeout here means "no free slot" and falls
//      through to the cloud APIs.
//   2. DeepSeek API (quota-gated).
//   3. OpenRouter API (quota-gated).
//   4. local Ollama (free, on-host) — last resort.
//
// Keys come from secrets_discord.php / env, never from the repo (the librarian
// is open-source). Returns { answer, backend } or null when every tier failed.
'use strict';
const axios = require('axios');
const {
    BRAIN_LLM_API_URL,
    BRAIN_LLM_MODEL,
    BRAIN_LLM_TIMEOUT_MS,
    deepseekApiKey,
    DEEPSEEK_API_URL,
    DEEPSEEK_MODEL,
    openrouterApiKey,
    OPENROUTER_API_URL,
    OPENROUTER_MODEL,
    OLLAMA_URL,
    OLLAMA_MODEL,
} = require('../config');

const TAG = '[Librarian Bot]';

async function _postOpenAI(url, apiKey, model, system, user, temperature, maxTokens, timeoutMs) {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    const resp = await axios.post(url, {
        model,
        messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
        ],
        stream: false,
        temperature,
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
    }, { timeout: timeoutMs, headers });
    if (resp.data && resp.data.error) {
        throw new Error(resp.data.error.message || JSON.stringify(resp.data.error));
    }
    const text = resp.data && resp.data.choices && resp.data.choices[0] &&
        resp.data.choices[0].message && resp.data.choices[0].message.content;
    return text && String(text).trim() ? String(text) : null;
}

/**
 * @param {object} opts
 * @param {string} opts.system
 * @param {string} opts.user
 * @param {number} [opts.temperature]
 * @param {number} [opts.maxTokens]
 * @param {boolean} [opts.cloud] - may the quota-gated cloud APIs be tried
 * @param {number} [opts.timeoutMs]
 * @param {string[]} [opts.stop] - local-tier stop sequences
 * @param {number} [opts.seed] - local-tier seed
 * @returns {Promise<{answer: string, backend: string}|null>}
 */
async function askLLM(opts) {
    const { system, user, temperature = 0.85, maxTokens = 0, cloud = false, timeoutMs = 60000, stop, seed } = opts || {};

    // 1. Resident GPU engine.
    if (BRAIN_LLM_API_URL) {
        try {
            const answer = await _postOpenAI(BRAIN_LLM_API_URL, null, BRAIN_LLM_MODEL,
                system, user, temperature, maxTokens, BRAIN_LLM_TIMEOUT_MS || timeoutMs);
            if (answer) return { answer, backend: 'brain' };
            console.warn(`${TAG} Resident engine returned empty — falling back to the cloud APIs.`);
        } catch (err) {
            console.warn(`${TAG} Resident engine unavailable (${err.message}) — falling back to the cloud APIs.`);
        }
    }

    // 2. DeepSeek API (quota-gated).
    if (cloud && deepseekApiKey) {
        try {
            const answer = await _postOpenAI(DEEPSEEK_API_URL, deepseekApiKey, DEEPSEEK_MODEL,
                system, user, temperature, maxTokens || 4096, timeoutMs);
            if (answer) return { answer, backend: 'deepseek' };
            console.warn(`${TAG} DeepSeek returned empty — falling back to OpenRouter.`);
        } catch (err) {
            console.warn(`${TAG} DeepSeek failed (${err.message}) — falling back to OpenRouter.`);
        }
    }

    // 3. OpenRouter API (quota-gated).
    if (cloud && openrouterApiKey) {
        try {
            const answer = await _postOpenAI(OPENROUTER_API_URL, openrouterApiKey, OPENROUTER_MODEL,
                system, user, temperature, maxTokens || 4096, timeoutMs);
            if (answer) return { answer, backend: 'openrouter' };
            console.warn(`${TAG} OpenRouter returned empty — falling back to local Ollama.`);
        } catch (err) {
            console.warn(`${TAG} OpenRouter failed (${err.message}) — falling back to local Ollama.`);
        }
    }

    // 4. Local Ollama (free, on-host).
    try {
        const resp = await axios.post(OLLAMA_URL, {
            model: OLLAMA_MODEL,
            system,
            prompt: user,
            stream: false,
            options: { temperature, num_ctx: 32768, ...(stop ? { stop } : {}), ...(seed !== undefined && seed !== null ? { seed } : {}) },
        }, { timeout: timeoutMs });
        const text = resp.data && resp.data.response;
        if (text && String(text).trim()) return { answer: String(text), backend: 'local' };
    } catch (err) {
        console.warn(`${TAG} Local Ollama failed (${err.message}).`);
    }
    return null;
}

module.exports = { askLLM };
