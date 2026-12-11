#!/usr/bin/env node
require('./paths');
// run_lowskill.js — focused tailor + submit pass for low-skill remote jobs
// Bypasses the score-based candidate selector and works directly off a
// title-based filter so clerical/VA/data-entry roles actually get applied to
// even though DevOps roles outscore them in the main pipeline.
//
// Usage:
//   node run_lowskill.js                # tailor + submit live
//   node run_lowskill.js --skip-submit  # tailor only
//   node run_lowskill.js --dry-run      # report what would happen, no calls

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('./db');
const config = require('./config');
const { tailorJob, loadOutputs } = require('./tailor');
const { closeBrowser, closeStrayPages } = require('./submitters/_browser');
let _sinceRecycle = 0;
async function tidyBrowser() { await closeStrayPages(); if (++_sinceRecycle >= 6) { _sinceRecycle = 0; await closeBrowser().catch(() => {}); } }

// Skip the link-out aggregators (remoteok / wwr / …) + the DataDome-banned
// SmartRecruiters here too. Empirically their low-skill listings are ~100%
// dead ends: remoteok bounces every "apply" through aiok.co (no submittable
// form) and WWR bounces to a register/Cloudflare wall, so they only ever
// produce can't_apply/submit_failed and waste a tailoring call + browser
// launch each. The real low-skill applies come from the direct-ATS boards
// (greenhouse / ashby / lever), so we draw the daily batch from those only.
// Shares the one list with run_auto.js via config.linkOutAggregators.
const LOWSKILL_SKIP_SOURCES = ['smartrecruiters', ...(config.linkOutAggregators || [])];

const greenhouse = require('./submitters/greenhouse');
const lever = require('./submitters/lever');
const generic = require('./submitters/generic');
const submitters = [greenhouse, lever, generic];

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const skipSubmit = args.includes('--skip-submit');

// Title patterns that mark a job as "low-skill / clerical / VA-friendly".
// Selection is title-only (description matches are too noisy).
const LOW_SKILL_TITLE_PATTERNS = [
    'data entry', 'data entry clerk', 'data entry specialist',
    'data entry operator', 'data entry coordinator',
    'transcriptionist', 'transcription',
    'content moderator', 'content moderation', 'content reviewer',
    'virtual assistant', 'remote assistant', 'tech va',
    'personal assistant', 'executive assistant', 'admin assistant',
    'administrative assistant', 'office assistant', 'remote secretary',
    'appointment setter', 'lead generation specialist',
    'sales development representative',
    'customer service representative', 'customer service rep',
    'chat support', 'live chat agent', 'email support',
    'community moderator', 'proofreader', 'translator',
    'survey taker', 'rater', 'search quality rater',
    'online tutor', 'esl tutor', 'english tutor',
    'recruiting coordinator', 'talent sourcer',
    'project coordinator', 'operations coordinator', 'operations associate',
    'bookkeeper', 'accounts payable', 'accounts receivable',
    'research assistant', 'market research',
];

function selectLowSkillJobs(limit = 30) {
    const where = LOW_SKILL_TITLE_PATTERNS.map(() => 'lower(title) LIKE ?').join(' OR ');
    const params = LOW_SKILL_TITLE_PATTERNS.map(t => '%' + t + '%');
    // Pre-filter dead link-out sources so the batch goes to jobs we can
    // actually submit (no aiok.co/WWR-register dead ends — see the const above).
    const skipPlaceholders = LOWSKILL_SKIP_SOURCES.map(() => '?').join(',');
    // Pick from new + drafted (drafted = previously tailored, ready to submit)
    const sql = `
        SELECT id, source, status, score, company, title, url, location, description, remote
        FROM jobs
        WHERE (${where})
          AND remote = 1
          AND status IN ('new', 'drafted')
          AND lower(source) NOT IN (${skipPlaceholders})
        ORDER BY score DESC, id DESC
        LIMIT ?
    `;
    return db.db.prepare(sql).all(...params, ...LOWSKILL_SKIP_SOURCES, limit);
}

// Collapse duplicate postings of the same role and drop anything we've ALREADY
// applied to (any source / prior run), so the low-skill pass never fires a
// second application to the same title+company. Mirrors run_auto.js's submit
// guard, but runs once up front so we don't waste tailoring on dupes either.
function dedupeJobs(jobs) {
    const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    const sameCompany = (a, b) => a === b || (a && b && (a.split(' ')[0] === b.split(' ')[0] || a.includes(b) || b.includes(a)));
    const applied = db.getJobs({ status: 'applied', minScore: 0, limit: 99999 });
    const seen = [];
    const out = [];
    for (const job of jobs) {
        const jt = norm(job.title), jc = norm(job.company);
        if (jt && jc) {
            const prior = applied.find(a => norm(a.title) === jt && sameCompany(norm(a.company), jc));
            if (prior) { console.log(`  ⊘ ${job.company} — ${job.title}: already applied (job #${prior.id} via ${prior.source})`); continue; }
            if (seen.find(s => s.t === jt && sameCompany(s.c, jc))) { console.log(`  ⊘ ${job.company} — ${job.title}: duplicate posting in batch`); continue; }
            seen.push({ t: jt, c: jc });
        }
        out.push(job);
    }
    return out;
}

async function main() {
    console.log('╔═══════════════════════════════════════════════════════╗');
    console.log('║       JOB BOT — LOW-SKILL FOCUSED PIPELINE          ║');
    console.log('╚═══════════════════════════════════════════════════════╝');
    console.log(`Mode: ${dryRun ? 'DRY RUN' : 'LIVE'} | Skip submit: ${skipSubmit}`);

    // Pull a larger pool, then dedupe down to 30 distinct roles so duplicate /
    // already-applied postings don't crowd out real ones (or get double-applied).
    const LOWSKILL_LIMIT = Math.max(1, parseInt(process.env.LOWSKILL_LIMIT || '40', 10) || 40);
    const MAX_PER_CO = Math.max(1, parseInt(process.env.MAX_APPS_PER_COMPANY || '2', 10) || 2);
    const coKey = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/s+/g, ' ').trim();
    const coCount = new Map();
    for (const a of db.getJobs({ status: 'applied', minScore: 0, limit: 99999 })) { const k = coKey(a.company); if (k) coCount.set(k, (coCount.get(k) || 0) + 1); }
    const jobs = dedupeJobs(selectLowSkillJobs(LOWSKILL_LIMIT * 3)).filter(j => {
        const k = coKey(j.company);
        if (!k) return true;
        if ((coCount.get(k) || 0) >= MAX_PER_CO) return false;
        coCount.set(k, (coCount.get(k) || 0) + 1);
        return true;
    }).slice(0, LOWSKILL_LIMIT);
    console.log(`\nFound ${jobs.length} low-skill remote jobs to process:\n`);
    jobs.forEach((j, i) => console.log(`  ${i + 1}. [${j.status}] [${j.source}] score=${j.score} ${j.company} — ${j.title}`));

    if (dryRun) {
        console.log('\n[dry-run] Exiting before tailor/submit.');
        return;
    }

    // ── TAILOR ────────────────────────────────────────────────────
    const ready = [];
    for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        console.log(`\n[tailor ${i + 1}/${jobs.length}] ${job.company} — ${job.title}`);
        try {
            await tailorJob(job.id, { force: false });
            console.log('  ✓ Tailored');
            ready.push(job);
        } catch (err) {
            console.error(`  ✗ Tailor failed: ${err.message.slice(0, 120)}`);
        }
        // Cooldown between LLM calls
        if (i < jobs.length - 1) {
            const wait = 3000 + Math.random() * 4000;
            await new Promise(r => setTimeout(r, wait));
        }
    }

    if (skipSubmit) {
        console.log(`\n[skip-submit] Tailored ${ready.length}. Exiting.`);
        return;
    }

    // ── SUBMIT ────────────────────────────────────────────────────
    console.log(`\n═══ SUBMITTING ${ready.length} APPLICATIONS ═══`);
    let applied = 0, failed = 0, manualReview = 0;
    for (let i = 0; i < ready.length; i++) {
        const job = ready[i];
        if (i > 0) await tidyBrowser();
        console.log(`\n[submit ${i + 1}/${ready.length}] ${job.company} — ${job.title}`);
        const submitter = submitters.find(s => s.canSubmit(job));
        if (!submitter) { console.log('  ⊘ no submitter'); continue; }

        const tailored = loadOutputs(job.id);
        if (!tailored || !tailored.cv) { console.log('  ⊘ no cv'); continue; }

        try {
            const result = await submitter.submit(job, tailored);
            console.log(`  ✓ Submitted via ${result.method}`);
            db.setStatus(job.id, 'applied');
            db.setNotes(job.id, `Auto-submitted via ${result.method} (low-skill pipeline) at ${new Date().toISOString()}`);
            applied++;
        } catch (err) {
            if (err.manualReview) {
                console.log(`  ⚑ Manual review queued: ${err.manualKitPath}`);
                db.setStatus(job.id, 'manual_review');
                db.setNotes(job.id, `Manual review: ${err.message}`);
                manualReview++;
            } else {
                console.error(`  ✗ Submit failed: ${err.message.slice(0, 120)}`);
                db.setStatus(job.id, 'submit_failed');
                db.setNotes(job.id, `Submit failed: ${err.message}`);
                failed++;
            }
        }

        if (i < ready.length - 1) {
            const wait = 8000 + Math.random() * 12000;
            console.log(`  [cooldown] ${(wait / 1000).toFixed(1)}s`);
            await new Promise(r => setTimeout(r, wait));
        }
    }

    console.log(`\n═══ DONE: applied=${applied} manual_review=${manualReview} failed=${failed} ═══`);
}

main()
    .catch(err => { console.error('Fatal:', err); process.exit(1); })
    .finally(() => closeBrowser().catch(() => {}));
