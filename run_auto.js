#!/usr/bin/env node
// run_auto.js — Fully automated job application pipeline
// Usage: node run_auto.js [--limit N] [--dry-run] [--skip-ingest] [--skip-submit]
//
// Pipeline: ingest → filter → tailor (Gemini) → submit (Puppeteer) → report
//
// Statuses flow: new → drafted → applied (or submit_failed)

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('./db');
const config = require('./config');
const { tailorJob, loadOutputs } = require('./tailor');
const { closeBrowser, closeStrayPages } = require('./submitters/_browser');
const RECYCLE_EVERY = parseInt(process.env.BROWSER_RECYCLE_EVERY || '6', 10);
let jobsSinceRecycle = 0;
// Close leftover tabs after every job and restart Chrome every few jobs, so leaks can't pile up.
async function tidyBrowser() {
    await closeStrayPages();
    if (++jobsSinceRecycle >= RECYCLE_EVERY) { jobsSinceRecycle = 0; await closeBrowser().catch(() => {}); }
}

// Submitters — order matters: provider-specific submitters are tried first
// (they have precise URL parsers and form layouts). Generic is the
// last-resort fallback for WWR / RemoteOK / Remotive / custom career pages.
const greenhouse = require('./submitters/greenhouse');
const lever = require('./submitters/lever');
const ashby = require('./submitters/ashby');
const smartrecruiters = require('./submitters/smartrecruiters');
const workable = require('./submitters/workable');
const recruitee = require('./submitters/recruitee');
const generic = require('./submitters/generic');
const submitters = [greenhouse, lever, ashby, smartrecruiters, workable, recruitee, generic];
const { detectTripwires } = require('./submitters/_tripwire');
const { manualReviewError } = require('./submitters/_kit');
const replyTracker = require('./track_replies');

function submitterName(s) {
    if (s === greenhouse) return 'Greenhouse';
    if (s === lever) return 'Lever';
    if (s === ashby) return 'Ashby';
    if (s === smartrecruiters) return 'SmartRecruiters';
    if (s === workable) return 'Workable';
    if (s === recruitee) return 'Recruitee';
    return 'Generic';
}

const dns = require('dns').promises;

// Transient network/DNS errors — distinct from a real submit failure. When one
// hits, we keep the job 'drafted' and retry next run instead of burning it as
// 'submit_failed' (the Jun 1 ERR_NAME_NOT_RESOLVED batch wipe).
function isNetworkError(err) {
    const m = (err && err.message) || '';
    return /ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION|ERR_NETWORK|ERR_PROXY|ERR_ADDRESS_UNREACHABLE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|socket hang up|net::ERR_|getaddrinfo/i.test(m);
}

// Lightweight connectivity preflight: if DNS can't resolve any known ATS host,
// we're offline — skip submitting so nothing gets falsely marked failed.
async function isOnline() {
    // Lenient: a transient DNS blip on the ATS hosts must NOT skip the whole
    // submit batch (that wasted a 50-job run once). Check very reliable hosts
    // too, and retry — only declare offline if everything fails across attempts.
    const hosts = ['google.com', 'cloudflare.com', 'one.one.one.one', 'job-boards.greenhouse.io', 'jobs.lever.co', 'api.ashbyhq.com'];
    for (let attempt = 0; attempt < 3; attempt++) {
        for (const h of hosts) {
            try { await dns.lookup(h); return true; } catch {}
        }
        await new Promise(r => setTimeout(r, 1500));
    }
    return false;
}

// ─── CLI FLAGS ────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const skipIngest = args.includes('--skip-ingest');
const skipSubmit = args.includes('--skip-submit');
// Re-attempt the manual_review + submit_failed backlog (jobs that already have
// tailored output on disk) with the current, fixed filler. You trigger this;
// it can mean ~200 real applications, so it is never on by default.
const retryManual = args.includes('--retry-manual');
// Optional cap on how many backlog jobs --retry-manual re-attempts (highest
// score first), for controlled/monitored rollout instead of all ~280 at once.
const retryLimitFlag = args.indexOf('--retry-limit');
const retryLimit = retryLimitFlag >= 0 ? parseInt(args[retryLimitFlag + 1]) : NaN;
// Which sources --retry-manual re-attempts. Aggregator sources (wwr/remoteok/
// remotive) link out to gated, often-expired external applications and mostly
// can't auto-submit, so the default is the direct-ATS submitters that actually
// work. Override with --retry-sources greenhouse,lever,ashby,... (or "all").
const retrySrcFlag = args.indexOf('--retry-sources');
const retrySources = (retrySrcFlag >= 0 && args[retrySrcFlag + 1] ? args[retrySrcFlag + 1] : 'greenhouse,lever,ashby')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const limitFlag = args.find(a => a.startsWith('--limit'));
const limitRaw = limitFlag ? parseInt(args[args.indexOf(limitFlag) + 1] || args[args.indexOf('--limit') + 1]) : NaN;
// Note: explicit 0 must be honored (use it to skip tailoring entirely);
// only fall back to 50 when the flag is absent or unparseable.
const batchLimit = Number.isFinite(limitRaw) ? limitRaw : 50;

// Spraying many roles at ONE employer reads as spam and can get the whole
// candidacy flagged, so cap how many applications go to any single company.
const MAX_APPS_PER_COMPANY = Math.max(1, parseInt(process.env.MAX_APPS_PER_COMPANY || '2', 10) || 2);
const normCo = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/s+/g, ' ').trim();
function appliedCounts() {
    const m = new Map();
    for (const a of db.getJobs({ status: 'applied', minScore: 0, limit: 99999 })) {
        const k = normCo(a.company); if (k) m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
}
const minScore = parseInt(process.env.AUTO_MIN_SCORE || '8');

// ─── REPORT STATE ─────────────────────────────────────────────────────
const report = {
    startedAt: new Date().toISOString(),
    ingested: 0,
    tailored: { success: 0, failed: 0, cached: 0, errors: [] },
    submitted: { success: 0, failed: 0, skipped: 0, errors: [] },
    jobs: [],
};

// ─── STEP 1: INGEST ──────────────────────────────────────────────────
async function stepIngest() {
    if (skipIngest) { console.log('[auto] Skipping ingest (--skip-ingest)'); return; }
    console.log('\n═══ STEP 1: INGESTING JOBS ═══');
    try {
        const { runAll } = require('./run_ingest');
        const result = await runAll();
        report.ingested = result?.grandNew || 0;
        console.log(`[auto] Ingested ${report.ingested} new jobs`);
    } catch (err) {
        console.error('[auto] Ingest error (continuing anyway):', err.message);
    }
}

// ─── STEP 2: SELECT CANDIDATES ───────────────────────────────────────
// Per-source round-robin: query each source's top-K independently, then
// round-robin across sources into the batch. Why per-source instead of
// "top-N overall then bucket": the score distribution is skewed — Ashby and
// Greenhouse score in the 80-140 band while Lever caps at ~50 and Recruitee
// at ~37. Picking top-500 by score and bucketing would never include Lever
// or Recruitee. Per-source queries put every source on the same footing.
// Comma-separated list of sources/hosts to skip in job selection. Two reasons
// a source is skipped by default:
//   1. SmartRecruiters — its DataDome layer escalates to IP-wide bans on
//      repeated captcha challenges, so we stop digging the hole deeper.
//   2. Link-out aggregators (config.linkOutAggregators: wwr/remoteok/remotive/
//      jobicy/arbeitnow/hackernews/…) — they don't host a submittable form, so
//      the auto-submit batch reliably fails on them and wastes slots that
//      should go to the direct-ATS core. They're still ingested + available to
//      run_lowskill.js and manual review; this only governs the DevOps batch.
// Override per-run via SKIP_SOURCES in .env (set SKIP_SOURCES='' to apply to
// every source again, or a custom comma list).
const DEFAULT_SKIP_SOURCES = ['smartrecruiters', ...(config.linkOutAggregators || [])].join(',');
const SKIP_SOURCES = (process.env.SKIP_SOURCES != null ? process.env.SKIP_SOURCES : DEFAULT_SKIP_SOURCES)
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const SKIP_HOST_RE = new RegExp(SKIP_SOURCES.map(s => s.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')).join('|'), 'i');

function shouldSkipJob(job) {
    if (!SKIP_SOURCES.length) return false;
    if (job.source && SKIP_SOURCES.includes(String(job.source).toLowerCase())) return true;
    if (job.url && SKIP_HOST_RE.test(job.url)) return true;
    return false;
}

function stepSelect() {
    console.log('\n═══ STEP 2: SELECTING CANDIDATES ═══');
    if (SKIP_SOURCES.length) {
        console.log(`[auto] Skipping sources: ${SKIP_SOURCES.join(', ')} (set SKIP_SOURCES='' in .env to re-enable)`);
    }

    const sources = db.listActiveSources({ status: 'new', minScore })
        .filter(s => !SKIP_SOURCES.includes(String(s).toLowerCase()));
    const perSourceK = Math.max(Math.ceil(batchLimit / Math.max(sources.length, 1)) * 3, 20);

    const bySource = new Map();
    for (const src of sources) {
        const rows = db.getJobs({
            status: 'new', source: src, minScore, limit: perSourceK,
        }).filter(j => !shouldSkipJob(j));
        bySource.set(src, rows);
    }

    // Round-robin into the batch. Sources cycle in a fixed order; within
    // each source jobs are already ordered by score desc.
    const candidates = [];
    const coCount = appliedCounts();
    let capSkipped = 0;
    let progress = true;
    while (candidates.length < batchLimit && progress) {
        progress = false;
        for (const src of sources) {
            if (candidates.length >= batchLimit) break;
            const next = bySource.get(src).shift();
            if (!next) continue;
            progress = true;
            const k = normCo(next.company);
            if (k && (coCount.get(k) || 0) >= MAX_APPS_PER_COMPANY) { capSkipped++; continue; }
            if (k) coCount.set(k, (coCount.get(k) || 0) + 1);
            candidates.push(next);
        }
    }
    if (capSkipped) console.log(`[auto] Skipped ${capSkipped} jobs: company already at the ${MAX_APPS_PER_COMPANY}-application cap`);

    const sourceCounts = candidates.reduce((acc, j) => {
        acc[j.source] = (acc[j.source] || 0) + 1; return acc;
    }, {});
    console.log(`[auto] Found ${candidates.length} new jobs (score >= ${minScore}, batch ${batchLimit}, per-source round-robin):`);
    for (const [src, n] of Object.entries(sourceCounts)) console.log(`         ${src}: ${n}`);

    // Drafted backlog — always submit all available, EXCEPT skipped sources
    const draftedLimit = Math.max(batchLimit, 50);
    const drafted = db.getJobs({ status: 'drafted', minScore: 0, limit: draftedLimit })
        .filter(j => !shouldSkipJob(j));
    console.log(`[auto] Found ${drafted.length} drafted jobs pending submission`);

    // --retry-manual: re-attempt the manual_review + submit_failed backlog with
    // the current, fixed filler. These already have tailored output on disk;
    // any without it are skipped in stepSubmit.
    let retryJobs = [];
    if (retryManual) {
        const allSrc = retrySources.includes('all');
        for (const st of ['manual_review', 'submit_failed']) {
            retryJobs.push(...db.getJobs({ status: st, minScore, limit: 9999 })
                .filter(j => !shouldSkipJob(j))
                .filter(j => allSrc || retrySources.includes(String(j.source || '').toLowerCase())));
        }
        retryJobs.sort((a, b) => (b.score || 0) - (a.score || 0)); // highest-relevance first
        if (Number.isFinite(retryLimit) && retryLimit >= 0) retryJobs = retryJobs.slice(0, retryLimit);
        console.log(`[auto] --retry-manual: queuing ${retryJobs.length} backlog jobs (sources: ${allSrc ? 'all' : retrySources.join('/')}, score >= ${minScore}${Number.isFinite(retryLimit) ? `, capped at ${retryLimit}` : ''})`);
    }

    return { toTailor: candidates, toSubmit: [...drafted, ...retryJobs] };
}

// ─── STEP 3: TAILOR ──────────────────────────────────────────────────
async function stepTailor(jobs) {
    console.log(`\n═══ STEP 3: TAILORING ${jobs.length} JOBS ═══`);
    const tailored = [];

    for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        console.log(`\n[tailor ${i + 1}/${jobs.length}] ${job.company} — ${job.title} (score: ${job.score})`);

        if (dryRun) {
            console.log('  [dry-run] Would tailor this job');
            report.tailored.success++;
            continue;
        }

        try {
            const result = await tailorJob(job.id, { force: false });
            if (result.cached) {
                console.log('  ✓ Using cached tailoring');
                report.tailored.cached++;
            } else {
                console.log('  ✓ Tailored successfully');
                report.tailored.success++;
            }
            tailored.push(job);
        } catch (err) {
            console.error(`  ✗ Tailor failed: ${err.message}`);
            report.tailored.failed++;
            report.tailored.errors.push({ jobId: job.id, company: job.company, title: job.title, error: err.message });
            // Don't set status to failed — leave as 'new' for retry next run
        }

        // Rate limit: wait between LLM calls
        if (i < jobs.length - 1 && !dryRun) {
            const wait = 3000 + Math.random() * 5000;
            console.log(`  [rate-limit] Waiting ${(wait / 1000).toFixed(1)}s...`);
            await new Promise(r => setTimeout(r, wait));
        }
    }

    return tailored;
}

// ─── STEP 4: SUBMIT ──────────────────────────────────────────────────
async function stepSubmit(jobs) {
    if (skipSubmit) {
        console.log('\n═══ STEP 4: SKIPPING SUBMIT (--skip-submit) ═══');
        report.submitted.skipped = jobs.length;
        return;
    }

    console.log(`\n═══ STEP 4: SUBMITTING ${jobs.length} APPLICATIONS ═══`);

    if (!dryRun && jobs.length && !(await isOnline())) {
        console.log('[auto] ⚠ Network/DNS appears down — skipping submit this run. Drafted jobs stay queued and retry next run.');
        report.submitted.skipped += jobs.length;
        report.networkDown = true;
        return;
    }

    // Abort the submit loop after a burst of consecutive network errors so a
    // mid-run outage doesn't churn through the whole batch.
    let consecutiveNetworkErrors = 0;
    const submitCoCount = appliedCounts();

    for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        if (i > 0 && !dryRun) await tidyBrowser();
        {
            const k = normCo(job.company);
            if (!dryRun && k && (submitCoCount.get(k) || 0) >= MAX_APPS_PER_COMPANY) {
                console.log(`
[submit ${i + 1}/${jobs.length}] ${job.company} — ${job.title}
  ⊘ Company cap (${MAX_APPS_PER_COMPANY}) reached — skipping`);
                db.setStatus(job.id, 'skipped');
                db.setNotes(job.id, `Skipped: already applied to ${MAX_APPS_PER_COMPANY} roles at this company`);
                report.submitted.skipped++;
                continue;
            }
        }
        console.log(`\n[submit ${i + 1}/${jobs.length}] ${job.company} — ${job.title}`);
        console.log(`  URL: ${job.url}`);

        // Duplicate guard — never send a SECOND application to a role we already
        // applied to via ANY source. The DB's UNIQUE(source, external_id) already
        // stops same-listing repeats, but the same job can appear from two
        // sources (e.g. Greenhouse + an aggregator) as separate rows; this skips
        // those by matching title + same/similar company against applied jobs.
        if (!dryRun) {
            const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
            const jt = norm(job.title), jc = norm(job.company);
            if (jt && jc) {
                const prior = db.getJobs({ status: 'applied', minScore: 0, limit: 99999 }).find(a => {
                    if (a.id === job.id || norm(a.title) !== jt) return false;
                    const ac = norm(a.company);
                    return ac === jc || ac.split(' ')[0] === jc.split(' ')[0] || ac.includes(jc) || jc.includes(ac);
                });
                if (prior) {
                    console.log(`  ⊘ Already applied to "${job.title}" at ${job.company} (job #${prior.id} via ${prior.source}) — skipping duplicate`);
                    db.setStatus(job.id, 'skipped');
                    db.setNotes(job.id, `Duplicate of already-applied job #${prior.id} (${prior.source})`);
                    report.submitted.skipped++;
                    report.jobs.push({ id: job.id, company: job.company, title: job.title, score: job.score, url: job.url, status: 'skipped', reason: `Duplicate of applied job #${prior.id}` });
                    continue;
                }
            }
        }

        // Find a submitter that can handle this URL
        const submitter = submitters.find(s => s.canSubmit(job));
        if (!submitter) {
            console.log('  ⊘ No submitter for this URL (no http/https)');
            report.submitted.skipped++;
            report.jobs.push({
                id: job.id, company: job.company, title: job.title,
                score: job.score, url: job.url, status: 'skipped',
                reason: 'No submitter matched (invalid URL)',
            });
            continue;
        }

        const name = submitterName(submitter);

        if (dryRun) {
            console.log(`  [dry-run] Would submit via ${name}`);
            report.submitted.skipped++;
            continue;
        }

        // Load tailored output
        let tailored = loadOutputs(job.id);
        if (!tailored || !tailored.cv || !tailored.candidateMatches) {
            // Output missing, or written for an older version of the profile/CV. Regenerate it
            // instead of skipping, so drafted jobs are never stuck.
            try {
                console.log('  ↻ Tailored output is missing or out of date — re-tailoring');
                await tailorJob(job.id, { force: true });
                tailored = loadOutputs(job.id);
            } catch (e) { console.log('  re-tailor failed: ' + String(e.message).slice(0, 100)); }
        }
        if (!tailored || !tailored.cv || !tailored.candidateMatches) {
            console.log('  ⊘ No tailored output found — skipping');
            report.submitted.skipped++;
            continue;
        }

        // ─── Anti-bot tripwire guard ───────────────────────────────────
        // If the JD embeds a canary instruction designed to catch automated /
        // AI applications (e.g. "if you're a human, type bananas in Q3",
        // "include the word flamingo to prove you read this"), do NOT
        // auto-apply. The bot can't honestly satisfy a human-only canary, and
        // auto-faking it would deceive a check the employer deliberately set
        // up. Route to manual_review with a kit so the human completes it.
        const trip = detectTripwires(`${job.title || ''}\n${job.description || ''}`);
        if (trip.found) {
            console.log(`  ⚑ Anti-bot tripwire detected — routing to manual review (human-only)`);
            console.log(`     ${trip.summary}`);
            const err = manualReviewError(job, tailored, job.url,
                `Anti-bot tripwire in JD (needs human completion) — ${trip.summary}`);
            db.setStatus(job.id, 'manual_review');
            db.setNotes(job.id, `Manual review (tripwire): ${trip.summary}`);
            report.submitted.manualReview = (report.submitted.manualReview || 0) + 1;
            report.submitted.tripwire = (report.submitted.tripwire || 0) + 1;
            report.jobs.push({
                id: job.id, company: job.company, title: job.title,
                score: job.score, url: job.url, status: 'manual_review',
                kit: err.manualKitPath, applyUrl: job.url,
                reason: `tripwire: ${trip.hits.map(h => h.tag).join(',')}`,
            });
            continue;
        }

        try {
            const result = await submitter.submit(job, tailored);
            console.log(`  ✓ Submitted via ${result.method}`);
            db.setStatus(job.id, 'applied');
            db.setNotes(job.id, `Auto-submitted via ${result.method} at ${new Date().toISOString()}`);
            report.submitted.success++;
            { const k = normCo(job.company); if (k) submitCoCount.set(k, (submitCoCount.get(k) || 0) + 1); }
            consecutiveNetworkErrors = 0;
            report.jobs.push({
                id: job.id, company: job.company, title: job.title,
                score: job.score, url: job.url, status: 'applied',
                method: result.method,
            });
        } catch (err) {
            // Any non-network outcome means we reached the server — reset the
            // consecutive-network-error counter used for outage detection.
            if (!isNetworkError(err)) consecutiveNetworkErrors = 0;
            // Can't-apply path: aggregator/affiliate redirect with no
            // submittable form. Mark cant_apply so the job is never
            // re-tailored or re-attempted in future runs (saves Gemini
            // quota and keeps the manual_review queue clean).
            if (err.cantApply) {
                console.log(`  ⊘ Can't apply: ${err.message}`);
                db.setStatus(job.id, 'cant_apply');
                db.setNotes(job.id, err.message);
                report.submitted.cantApply = (report.submitted.cantApply || 0) + 1;
                report.jobs.push({
                    id: job.id, company: job.company, title: job.title,
                    score: job.score, url: job.url, status: 'cant_apply',
                    reason: err.message,
                });
            } else if (err.manualReview) {
                console.log(`  ⚑ Manual review queued: ${err.manualKitPath}`);
                db.setStatus(job.id, 'manual_review');
                db.setNotes(job.id, `Manual review: ${err.message}`);
                report.submitted.manualReview = (report.submitted.manualReview || 0) + 1;
                report.jobs.push({
                    id: job.id, company: job.company, title: job.title,
                    score: job.score, url: job.url, status: 'manual_review',
                    kit: err.manualKitPath, applyUrl: err.applyUrl,
                });
            } else if (isNetworkError(err)) {
                // Transient connectivity failure — keep the job drafted and
                // retry next run rather than marking it failed.
                console.error(`  ⚠ Network error (left drafted, will retry): ${err.message}`);
                db.setNotes(job.id, `Network error, will retry: ${err.message}`);
                report.submitted.networkRetry = (report.submitted.networkRetry || 0) + 1;
                report.jobs.push({
                    id: job.id, company: job.company, title: job.title,
                    score: job.score, url: job.url, status: 'network_retry',
                    error: err.message,
                });
                if (++consecutiveNetworkErrors >= 3) {
                    console.error('  ⚠ 3 consecutive network errors — network appears down. Aborting remaining submits; drafted jobs retry next run.');
                    report.networkDown = true;
                    break;
                }
                continue; // skip the human-like cooldown; move on fast
            } else {
                if (/createTarget timed out|Target closed|Session closed|Protocol error|Connection closed|Navigating frame was detached/i.test(err.message || '')) {
                    console.log('  ↻ Browser looks wedged — recycling it for the next job');
                    await closeBrowser().catch(() => {});
                    // A wedged browser is our infrastructure failing, not the job. Keep the
                    // job drafted and retry it (max 3 attempts) instead of burning it.
                    const prev = /Browser error, will retry (attempt (d+))/.exec(job.notes || '');
                    const attempt = (prev ? parseInt(prev[1], 10) : 0) + 1;
                    if (attempt < 3) {
                        console.error(`  ⚠ Browser error (left drafted, attempt ${attempt}/3): ${String(err.message).slice(0, 100)}`);
                        db.setNotes(job.id, `Browser error, will retry (attempt ${attempt}): ${String(err.message).slice(0, 120)}`);
                        report.submitted.networkRetry = (report.submitted.networkRetry || 0) + 1;
                        report.jobs.push({ id: job.id, company: job.company, title: job.title, score: job.score, url: job.url, status: 'browser_retry', error: err.message });
                        continue;
                    }
                }
                console.error(`  ✗ Submit failed: ${err.message}`);
                db.setStatus(job.id, 'submit_failed');
                db.setNotes(job.id, `Submit failed: ${err.message}`);
                report.submitted.failed++;
                report.submitted.errors.push({ jobId: job.id, company: job.company, title: job.title, error: err.message });
                report.jobs.push({
                    id: job.id, company: job.company, title: job.title,
                    score: job.score, url: job.url, status: 'submit_failed',
                    error: err.message,
                });
            }
        }

        // Wait between submissions to look human
        if (i < jobs.length - 1) {
            const wait = 8000 + Math.random() * 12000;
            console.log(`  [cooldown] Waiting ${(wait / 1000).toFixed(1)}s before next application...`);
            await new Promise(r => setTimeout(r, wait));
        }
    }
}

// ─── STEP 5: REPORT ──────────────────────────────────────────────────
function stepReport() {
    console.log('\n═══ STEP 5: GENERATING REPORT ═══');
    report.finishedAt = new Date().toISOString();

    // Summary stats
    const stats = db.stats(minScore);
    report.dbStats = stats;

    // Save report
    const reportDir = require('./paths').p('reports');
    fs.mkdirSync(reportDir, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const reportPath = path.join(reportDir, `run-${timestamp}.json`);
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');

    // Also generate a human-readable report
    const readablePath = path.join(reportDir, `run-${timestamp}.txt`);
    const lines = [
        `═══════════════════════════════════════════════════════`,
        `  JOB BOT AUTO-RUN REPORT`,
        `  ${report.startedAt} → ${report.finishedAt}`,
        `═══════════════════════════════════════════════════════`,
        ``,
        `TAILORING:`,
        `  New tailored:  ${report.tailored.success}`,
        `  From cache:    ${report.tailored.cached}`,
        `  Failed:        ${report.tailored.failed}`,
        ``,
        `SUBMISSIONS:`,
        `  Applied:       ${report.submitted.success}`,
        `  Manual review: ${report.submitted.manualReview || 0}`,
        `  Can't apply:   ${report.submitted.cantApply || 0}`,
        `  Failed:        ${report.submitted.failed}`,
        `  Skipped:       ${report.submitted.skipped}`,
        ``,
    ];

    if (report.jobs.length > 0) {
        lines.push(`APPLICATIONS:`);
        for (const j of report.jobs) {
            const icon = j.status === 'applied' ? '✓' : j.status === 'skipped' ? '⊘' : '✗';
            lines.push(`  ${icon} [${j.status}] ${j.company} — ${j.title}`);
            lines.push(`    Score: ${j.score} | URL: ${j.url}`);
            if (j.method) lines.push(`    Method: ${j.method}`);
            if (j.error) lines.push(`    Error: ${j.error}`);
            if (j.reason) lines.push(`    Reason: ${j.reason}`);
            lines.push('');
        }
    }

    if (report.tailored.errors.length > 0) {
        lines.push(`TAILOR ERRORS:`);
        for (const e of report.tailored.errors) {
            lines.push(`  ✗ ${e.company} — ${e.title}: ${e.error}`);
        }
        lines.push('');
    }

    if (report.submitted.errors.length > 0) {
        lines.push(`SUBMIT ERRORS:`);
        for (const e of report.submitted.errors) {
            lines.push(`  ✗ ${e.company} — ${e.title}: ${e.error}`);
        }
        lines.push('');
    }

    // DB overview
    lines.push(`DATABASE OVERVIEW:`);
    if (stats.byStatus) {
        for (const row of stats.byStatus) {
            lines.push(`  ${row.status}: ${row.n}`);
        }
    }
    lines.push('');

    const readableContent = lines.join('\n');
    fs.writeFileSync(readablePath, readableContent, 'utf8');

    // Print summary to console
    console.log('\n' + readableContent);
    console.log(`Reports saved to:`);
    console.log(`  ${reportPath}`);
    console.log(`  ${readablePath}`);

    return { reportPath, readablePath };
}

// ─── MAIN ─────────────────────────────────────────────────────────────
async function main() {
    console.log('╔═══════════════════════════════════════════════════════╗');
    console.log('║          JOB BOT — FULLY AUTOMATIC PIPELINE          ║');
    console.log('╚═══════════════════════════════════════════════════════╝');
    console.log(`Mode: ${dryRun ? 'DRY RUN' : 'LIVE'} | Batch limit: ${batchLimit} | Min score: ${minScore}`);
    if (skipIngest) console.log('Skipping ingest');
    if (skipSubmit) console.log('Skipping submit');
    console.log('');

    try {
        // Step 1: Ingest new jobs
        await stepIngest();

        // Step 2: Select candidates
        const { toTailor, toSubmit } = stepSelect();

        // Step 3: Tailor new jobs
        const newlyTailored = await stepTailor(toTailor);

        // Step 4: Submit all drafted jobs (existing + newly tailored)
        const allToSubmit = [...toSubmit, ...newlyTailored];
        // Deduplicate by id
        const seen = new Set();
        const uniqueSubmit = allToSubmit.filter(j => {
            if (seen.has(j.id)) return false;
            seen.add(j.id);
            return true;
        });
        await stepSubmit(uniqueSubmit);

        // Step 5: Close the loop — match inbox replies to past applications so
        // the conversion funnel (applied → acknowledged → interview/rejected)
        // stays fresh. Never let it break the apply pipeline.
        if (!dryRun) {
            try { await replyTracker.run({ days: 21 }); }
            catch (e) { console.log(`[auto] Reply tracking skipped: ${(e.message || e).toString().slice(0, 120)}`); }

            // Step 5b: Re-train the self-optimizing scorer on the freshest
            // outcomes (cheap, DB-only). Next run's ingest re-scores against
            // the updated weights. Never let it break the pipeline.
            try {
                const learn = require('./learn');
                const weights = learn.computeWeights();
                learn.writeWeights(weights);
                const moved = Object.keys(weights.features).length;
                console.log(`[auto] Learned scorer updated: ${weights.meta.applications} apps, ${weights.meta.responded} responded → ${moved} feature weight(s)`);
            } catch (e) { console.log(`[auto] Scorer learning skipped: ${(e.message || e).toString().slice(0, 120)}`); }
        }

        // Step 6: Generate report
        stepReport();

    } catch (err) {
        console.error('\n[auto] Fatal error:', err);
        report.fatalError = err.message;
        stepReport();
        process.exit(1);
    } finally {
        await closeBrowser().catch(() => {});
    }
}

main();
