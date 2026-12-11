require('./paths');
// llm.js — small, provider-agnostic "give me JSON" helper.
//
// Providers (tried in order, each with key rotation + retry):
//   1. Gemini   (GEMINI_API_KEY, comma-separated keys)
//   2. Mistral  (MISTRAL_API_KEY, comma-separated keys)  <- free "Experiment" plan
//   3. Groq     (GROQ_API_KEY)
// Anything without a key is skipped. There is deliberately NO weak local-model
// fallback here: callers that need one (tailor.js) add it themselves.
require('dotenv').config();
const axios = require('axios');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const keyList = name => (process.env[name] || '').split(',').map(s => s.trim()).filter(Boolean);

function parseJSONLoose(text) {
    let t = String(text || '').trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '');
    try { return JSON.parse(t); } catch {}
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
    throw new Error('non-JSON reply: ' + t.slice(0, 120));
}

// Generic OpenAI-compatible chat endpoint (Mistral, Groq, ...).
async function chatJSON({ name, url, keys, model, prompt, maxTokens = 8192, temperature = 0.7, jsonMode = true, extra = {} }) {
    if (!keys.length) throw new Error(`${name}: no API key set`);
    const attempts = Math.min(keys.length * 3, 8);
    let idx = 0, lastErr = 'unknown';
    for (let i = 0; i < attempts; i++) {
        if (i > 0) await sleep(Math.min(1500 * Math.pow(1.6, i - 1), 15000));
        const key = keys[idx % keys.length];
        let r;
        try {
            r = await axios.post(url, {
                model, messages: [{ role: 'user', content: prompt }],
                temperature, max_tokens: maxTokens, ...(jsonMode ? { response_format: { type: 'json_object' } } : {}), ...extra,
            }, { timeout: 90000, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, validateStatus: () => true });
        } catch (e) { lastErr = e.code || e.message; continue; }
        if ([429, 500, 502, 503, 504].includes(r.status)) { lastErr = `HTTP ${r.status}`; idx++; continue; }
        if (r.status !== 200) throw new Error(`${name} ${r.status}: ${(r.data && r.data.error && (r.data.error.message || r.data.error)) || JSON.stringify(r.data).slice(0, 200)}`);
        const text = r.data && r.data.choices && r.data.choices[0] && r.data.choices[0].message && r.data.choices[0].message.content;
        try { return parseJSONLoose(text); } catch (e) { lastErr = e.message; idx++; }
    }
    throw new Error(`${name} failed after ${attempts} attempts (${lastErr})`);
}

function callMistral(prompt, opts = {}) {
    return chatJSON({
        name: 'Mistral', url: 'https://api.mistral.ai/v1/chat/completions',
        keys: keyList('MISTRAL_API_KEY'), model: process.env.MISTRAL_MODEL || 'mistral-small-latest', prompt, ...opts,
    });
}
// NVIDIA NIM (build.nvidia.com): free API key, OpenAI-compatible. JSON mode is not supported by every
// hosted model, so it is off here; the prompt demands strict JSON and parseJSONLoose handles stray text.
function callNvidia(prompt, opts = {}) {
    return chatJSON({
        name: 'NVIDIA', url: 'https://integrate.api.nvidia.com/v1/chat/completions',
        keys: keyList('NVIDIA_API_KEY'), model: process.env.NVIDIA_MODEL || 'nvidia/nemotron-3.5-lightning-30b-a3b',
        prompt: prompt + String.fromCharCode(10, 10) + 'Respond with ONLY the JSON object, no markdown fences and no commentary.', jsonMode: false, extra: { chat_template_kwargs: { enable_thinking: false } }, ...opts,
    });
}
function callGroqJSON(prompt, opts = {}) {
    return chatJSON({
        name: 'Groq', url: 'https://api.groq.com/openai/v1/chat/completions',
        keys: keyList('GROQ_API_KEY'), model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile', prompt, ...opts,
    });
}
async function callGeminiJSON(prompt, { maxTokens = 16384, temperature = 0.8 } = {}) {
    const keys = keyList('GEMINI_API_KEY');
    if (!keys.length) throw new Error('Gemini: no API key set');
    const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    const attempts = Math.min(keys.length * 2, 8);
    let idx = Math.floor(Math.random() * keys.length), lastErr = 'unknown';
    for (let i = 0; i < attempts; i++) {
        if (i > 0) await sleep(Math.min(1500 * Math.pow(1.5, i - 1), 12000));
        let r;
        try {
            r = await axios.post(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${keys[idx % keys.length]}`, {
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                generationConfig: { temperature, topP: 0.95, maxOutputTokens: maxTokens, responseMimeType: 'application/json' },
            }, { timeout: 90000, headers: { 'Content-Type': 'application/json' }, validateStatus: () => true });
        } catch (e) { lastErr = e.code || e.message; idx++; continue; }
        if ([429, 500, 502, 503, 504].includes(r.status)) { lastErr = `HTTP ${r.status}`; idx++; continue; }
        if (r.status !== 200) throw new Error(`Gemini ${r.status}: ${(r.data && r.data.error && r.data.error.message) || ''}`);
        const text = r.data && r.data.candidates && r.data.candidates[0] && r.data.candidates[0].content && r.data.candidates[0].content.parts && r.data.candidates[0].content.parts[0] && r.data.candidates[0].content.parts[0].text;
        try { return parseJSONLoose(text); } catch (e) { lastErr = e.message; idx++; }
    }
    throw new Error(`Gemini failed after ${attempts} attempts (${lastErr})`);
}

// Try every configured cloud provider in order; throw only if all fail.
async function generateJSON(prompt, opts = {}) {
    const chain = [['Gemini', callGeminiJSON], ['Mistral', callMistral], ['Nvidia', callNvidia], ['Groq', callGroqJSON]]
        .filter(([n]) => keyList(n.toUpperCase() + '_API_KEY').length);
    if (!chain.length) throw new Error('No LLM API keys configured');
    const errs = [];
    for (const [name, fn] of chain) {
        try { return await fn(prompt, opts); }
        catch (e) { errs.push(`${name}: ${String(e.message).slice(0, 80)}`); }
    }
    throw new Error('All LLM providers failed — ' + errs.join(' | '));
}

module.exports = { generateJSON, callMistral, callNvidia, callGeminiJSON, callGroqJSON, parseJSONLoose, keyList };
