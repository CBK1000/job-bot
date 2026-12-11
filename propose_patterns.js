#!/usr/bin/env node
// propose_patterns.js — Expand the bot's defaultQAPairs catalog by
// combining (b) mining your past Q&A history with (c) asking Gemini to
// generate a comprehensive baseline of common ATS questions.
//
// Reads:    output/<jobId>/llm_qa.json  (persisted by _llm_answer.js)
// Produces: proposed_patterns.json     (review, then promote)
//
// Run with:   node propose_patterns.js
//
// You review the JSON, copy the entries you want into
// submitters/_filler.js → defaultQAPairs. Nothing goes live without
// you copying it in by hand — safe and reversible.

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const OUTPUT_DIR = require('./paths').p('output');
const PROPOSAL_FILE = path.join(__dirname, 'proposed_patterns.json');

const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
const ALL_KEYS = (process.env.GEMINI_API_KEY || '').split(',').map(k => k.trim()).filter(Boolean);
const GROQ_KEYS = (process.env.GROQ_API_KEY || '').split(',').map(k => k.trim()).filter(Boolean);

// ─── PART 1: MINE PAST Q&A ───────────────────────────────────────────────
function mineHistory() {
    if (!fs.existsSync(OUTPUT_DIR)) return { jobs: 0, byQuestion: new Map() };
    const jobDirs = fs.readdirSync(OUTPUT_DIR);
    const byQuestion = new Map();  // normLabel → { label, kind, answers: Set, jobs: Set, frequency }
    let jobs = 0;
    for (const jobDir of jobDirs) {
        const qaPath = path.join(OUTPUT_DIR, jobDir, 'llm_qa.json');
        if (!fs.existsSync(qaPath)) continue;
        let data;
        try { data = JSON.parse(fs.readFileSync(qaPath, 'utf8')); }
        catch { continue; }
        jobs++;
        for (const p of data.pairs || []) {
            const key = (p.label || '').toLowerCase().replace(/\s+/g, ' ').replace(/[✱*]/g, '').trim();
            if (!key || key.length < 6) continue;
            if (!byQuestion.has(key)) {
                byQuestion.set(key, {
                    normLabel: key,
                    label: p.label,
                    kind: p.kind,
                    answers: new Set(),
                    jobs: new Set(),
                    options: p.options || null,
                    frequency: 0,
                });
            }
            const e = byQuestion.get(key);
            e.answers.add(String(p.answer).slice(0, 200));
            e.jobs.add(jobDir);
            e.frequency = e.jobs.size;
        }
    }
    return { jobs, byQuestion };
}

// ─── PART 2: ASK GEMINI / GROQ FOR PROPOSALS ────────────────────────────
async function callLLMOnce(prompt) {
    // Try Gemini, fall back to Groq.
    for (const key of ALL_KEYS) {
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`;
            const r = await axios.post(url, {
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                generationConfig: {
                    temperature: 0.3, topP: 0.9, maxOutputTokens: 8192,
                    responseMimeType: 'application/json',
                },
            }, { timeout: 90000, validateStatus: () => true });
            if (r.status === 200) {
                const text = r.data?.candidates?.[0]?.content?.parts?.[0]?.text;
                if (text) {
                    const clean = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
                    return JSON.parse(clean);
                }
            }
        } catch { /* try next key */ }
    }
    // Groq fallback
    for (const key of GROQ_KEYS) {
        try {
            const r = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
                model: GROQ_MODEL,
                messages: [{ role: 'user', content: prompt }],
                temperature: 0.3, top_p: 0.9, max_tokens: 8192,
                response_format: { type: 'json_object' },
            }, {
                timeout: 90000,
                headers: { 'Authorization': `Bearer ${key}` },
                validateStatus: () => true,
            });
            if (r.status === 200) {
                const text = r.data?.choices?.[0]?.message?.content;
                if (text) {
                    const clean = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
                    return JSON.parse(clean);
                }
            }
        } catch { /* try next key */ }
    }
    throw new Error('All LLM keys failed');
}

function buildPrompt(observed, profile) {
    const current = profile.currentRole || (profile.experience || []).find(item => !item.end) || {};
    const top = [...observed.byQuestion.values()]
        .sort((a, b) => b.frequency - a.frequency)
        .slice(0, 60);  // top 60 by frequency
    const observedBlock = top.length === 0 ? '(no past Q&A history yet — generate a baseline only)' :
        top.map((e, i) => {
            const answers = [...e.answers].slice(0, 3).map(a => a.slice(0, 80)).join(' | ');
            return `${i+1}. [${e.kind} | seen in ${e.frequency} job(s)] "${e.label.slice(0, 120)}"\n   recent answers: ${answers}`;
        }).join('\n');

    return `You are helping curate a regex-pattern catalog for an automated job-application bot. The bot already has a hand-curated list of ~50 patterns; we want to PROPOSE additional patterns to extend it.

CANDIDATE PROFILE (so your value-suggestions are correct):
- ${profile.name || ''}, ${current.title || ''} at ${current.company || ''}
- Location: see profile.json — applies remote globally
- Professional profile: ${profile.headline || ''}
- Work authorization: ${profile.workAuth || ''}
- Salary expectation: $70k–$90k USD/year
- Notice period: see faq.json
- Pronouns: see faq.json

PART A — MINED QUESTIONS (Q&A pairs the bot has actually encountered in real ATS forms):
${observedBlock}

PART B — GENERIC BASELINE: in addition to A, propose patterns for COMMON ATS questions the bot hasn't encountered yet — typical Greenhouse / Lever / Ashby / Workable / SmartRecruiters / Recruitee fields. Focus on universally-recurring questions across companies.

RULES FOR YOUR PROPOSALS:
- Each proposal is a JSON object: { "labelRegex": "...", "value": "...", "kind": "text"|"select"|"radio"|"combobox"|"textarea", "rationale": "one sentence why", "source": "mined"|"baseline" }
- labelRegex is a JavaScript regex pattern (no slashes / flags) — case-insensitive matching is assumed. Use lowercase. Use \\b for word boundaries. Use alternation | for synonyms.
- value is the canonical answer. Pick the BEST single answer the candidate would always give. Don't propose patterns whose answer depends heavily on the specific job (those should be LLM-generated, not pattern-matched).
- Prefer broad, recurring questions over one-off niche ones. Don't propose a pattern for a question seen only once with no clear repeat-pattern.
- Don't duplicate existing patterns (the bot already covers: salary, notice period, work authorization, country, location, gender, race/ethnicity, veteran status, disability, pronouns, hispanic/latino, referral, LinkedIn URL, portfolio, GitHub, current company/title, years of experience generic + AWS/K8s/Terraform/Python/Linux/CI-CD, hear-about-us, why-this-company, why-this-role, greatest-strength, accomplishment, currently-employed, reason-for-leaving, references-available, NDA, background-check, drug-test, criminal-record, felony, willing-to-relocate).
- For pure binary yes/no consent questions, prefer "Yes" only when truthful (background-check, work-eligibility, NDA-sign, willing-to-overlap).

Output a single JSON object with a "patterns" array. No commentary outside the JSON.`;
}

// ─── PART 3: MAIN ────────────────────────────────────────────────────────
async function main() {
    if (!ALL_KEYS.length && !GROQ_KEYS.length) {
        console.error('Need GEMINI_API_KEY or GROQ_API_KEY in .env');
        process.exit(1);
    }

    console.log('Mining past Q&A history…');
    const observed = mineHistory();
    console.log(`  Found ${observed.byQuestion.size} unique questions across ${observed.jobs} jobs`);
    if (observed.byQuestion.size > 0) {
        const top10 = [...observed.byQuestion.values()].sort((a, b) => b.frequency - a.frequency).slice(0, 10);
        console.log(`  Top recurring questions:`);
        for (const e of top10) {
            console.log(`    [${e.frequency}× | ${e.kind}] ${e.label.slice(0, 80)}`);
        }
    }

    const profile = require(require('./paths').profilePath);
    const prompt = buildPrompt(observed, profile);

    console.log('\nAsking LLM for pattern proposals…');
    let response;
    try { response = await callLLMOnce(prompt); }
    catch (e) {
        console.error('LLM call failed:', e.message);
        process.exit(1);
    }
    const patterns = Array.isArray(response.patterns) ? response.patterns : [];
    if (!patterns.length) {
        console.error('LLM returned no patterns. Raw response:', JSON.stringify(response).slice(0, 400));
        process.exit(1);
    }

    // Validate + sort: regex compiles, has both labelRegex and value.
    const valid = [];
    for (const p of patterns) {
        if (!p.labelRegex || p.value == null) continue;
        try { new RegExp(p.labelRegex, 'i'); } catch { continue; }
        valid.push(p);
    }

    const out = {
        generatedAt: new Date().toISOString(),
        jobsAnalyzed: observed.jobs,
        uniqueQuestionsSeen: observed.byQuestion.size,
        totalProposals: valid.length,
        minedProposals: valid.filter(p => p.source === 'mined').length,
        baselineProposals: valid.filter(p => p.source === 'baseline').length,
        patterns: valid,
    };

    fs.writeFileSync(PROPOSAL_FILE, JSON.stringify(out, null, 2), 'utf8');
    console.log(`\n✓ Wrote ${valid.length} proposals to ${PROPOSAL_FILE}`);
    console.log(`  ${out.minedProposals} from your real history, ${out.baselineProposals} generic baseline`);
    console.log(`\nReview, then copy the ones you want into:`);
    console.log(`  submitters/_filler.js → function defaultQAPairs()`);
    console.log(`\nFormat to copy:`);
    console.log(`  { labelRegex: '...', value: '...' },`);

    // Print top 5 of each source for quick preview
    console.log(`\n─── Top mined proposals ───`);
    for (const p of valid.filter(x => x.source === 'mined').slice(0, 8)) {
        console.log(`  /${p.labelRegex}/ → "${String(p.value).slice(0, 60)}"`);
        console.log(`    ${p.rationale || ''}`);
    }
    console.log(`\n─── Top baseline proposals ───`);
    for (const p of valid.filter(x => x.source === 'baseline').slice(0, 8)) {
        console.log(`  /${p.labelRegex}/ → "${String(p.value).slice(0, 60)}"`);
        console.log(`    ${p.rationale || ''}`);
    }
}

main().catch(e => { console.error(e); process.exit(1); });
