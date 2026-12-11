// learn.js — self-optimizing scorer layer.
//
// The static scorer (filter.js + config.scoring) encodes the user's FIXED
// preferences (DevOps/SRE, remote, truthful guards). This module adds a thin
// LEARNED layer on top: it reads the real conversion outcomes the reply
// tracker records in jobs.db and works out which job features (source,
// keyword, seniority) actually earn responses — then nudges future scores
// toward what converts.
//
// Design principles (all deliberate, given how little outcome data exists):
//   • NUDGE, never veto. The learned adjustment is bounded (±TOTAL_CAP) and is
//     added AFTER the static scorer decides pass/fail, so it only re-ranks
//     within a tier — it can't rescue an excluded job or kill a good one.
//   • Heavy Bayesian smoothing toward the base rate. With ~18 responses across
//     150 applications, raw per-feature rates are mostly noise. A feature must
//     accumulate real evidence (n ≥ MIN_SAMPLE, and even then it's pulled
//     hard toward the baseline by ALPHA) before it moves the score. So on day
//     one almost nothing moves — correct — and it sharpens as data arrives.
//   • Graded outcomes, not binary. An interview counts for far more than an
//     auto-acknowledgement, so the signal isn't swamped by ATS auto-acks.
//   • Transparent. `node learn.js` prints exactly what it learned and writes
//     learned_weights.json; the bonus is tagged into matched_terms at score
//     time (~learn:+N) so any ranking is explainable.
//
// CLI: node learn.js            → compute, print report, write weights file
//      node learn.js --dry-run  → compute + print, do NOT write the file

const fs = require('fs');
const path = require('path');

const WEIGHTS_PATH = require('./paths').p('learned_weights.json');

// Funnel statuses the reply tracker advances jobs through (track_replies.js).
const APPLIED_FAMILY = ['applied', 'acknowledged', 'replied', 'assessment', 'interview', 'rejected'];
// Graded value of each terminal status. 'applied' = no response yet = 0.
// 'rejected' = they engaged but said no = 0 (neutral; not a fit signal either
// way). Human reply / assessment / interview are the real positive signal.
const OUTCOME_VALUE = { applied: 0, acknowledged: 0.2, replied: 1, assessment: 2, interview: 3, rejected: 0 };
// "Responded" (any human or automated reply) — reported as a sanity metric.
const RESPONDED = new Set(['acknowledged', 'replied', 'assessment', 'interview', 'rejected']);

// Tuning. Conservative on purpose — see header.
const ALPHA = 12;             // prior strength: pulls each feature toward baseMean
const MIN_SAMPLE = 4;         // a feature needs ≥ this many applications to count
const SCALE = 14;             // log-lift → points
const PER_FEATURE_CAP = 12;   // max |bonus| from a single feature
const TOTAL_CAP = 40;         // max |bonus| summed across a job's features

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// Extract the learnable features of a job. Must stay in sync between training
// (computeWeights) and scoring (scoreBonus) — both call this.
function featuresFor(job) {
    const feats = [];
    if (job.source) feats.push('source:' + String(job.source).toLowerCase().trim());

    const terms = Array.isArray(job.matched_terms)
        ? job.matched_terms
        : String(job.matched_terms || '').split(',');
    for (let t of terms) {
        t = String(t).trim().toLowerCase();
        if (!t) continue;
        if (t.startsWith('!')) continue;     // excluded keywords — not a positive feature
        if (t.startsWith('~')) continue;      // our own ~learn:+N tag — never feed it back in
        if (t === 'remote' || t === 'us-only') continue;  // meta flags, present on ~everything
        feats.push('kw:' + t);
    }

    if (/\b(senior|sr\.?|staff|principal|lead)\b/i.test(job.title || '')) feats.push('seniority:senior');
    return feats;
}

// ─── TRAINING ────────────────────────────────────────────────────────────
function computeWeights() {
    const { db } = require('./db');   // lazy: scoring path never opens the DB
    const placeholders = APPLIED_FAMILY.map(() => '?').join(',');
    const rows = db.prepare(
        `SELECT title, source, score, matched_terms, status
         FROM jobs WHERE status IN (${placeholders})`
    ).all(...APPLIED_FAMILY);

    const total = rows.length;
    let sumOutcome = 0, responded = 0, positive = 0;
    // feature → { n, sum, responded, positive }
    const acc = new Map();

    for (const r of rows) {
        const v = OUTCOME_VALUE[r.status] || 0;
        sumOutcome += v;
        const didRespond = RESPONDED.has(r.status);
        const isPositive = r.status === 'assessment' || r.status === 'interview' || r.status === 'replied';
        if (didRespond) responded++;
        if (isPositive) positive++;
        for (const f of featuresFor(r)) {
            const a = acc.get(f) || { n: 0, sum: 0, responded: 0, positive: 0 };
            a.n++; a.sum += v;
            if (didRespond) a.responded++;
            if (isPositive) a.positive++;
            acc.set(f, a);
        }
    }

    const baseMean = total ? sumOutcome / total : 0;
    const features = {};
    for (const [f, a] of acc) {
        if (a.n < MIN_SAMPLE) continue;
        // Smoothed mean outcome for this feature, pulled toward baseMean by ALPHA.
        const mean = (a.sum + ALPHA * baseMean) / (a.n + ALPHA);
        const lift = baseMean > 0 ? mean / baseMean : 1;
        const bonus = baseMean > 0
            ? Math.round(clamp(SCALE * Math.log(lift), -PER_FEATURE_CAP, PER_FEATURE_CAP))
            : 0;
        if (bonus === 0) continue;   // keep the file to the features that actually move a score
        features[f] = {
            n: a.n,
            responded: a.responded,
            positive: a.positive,
            mean: +mean.toFixed(3),
            lift: +lift.toFixed(2),
            bonus,
        };
    }

    const meta = {
        generated_at: new Date().toISOString(),
        applications: total,
        responded,
        positive,
        base_mean: +baseMean.toFixed(3),
        response_rate: total ? +(responded / total * 100).toFixed(1) : 0,
        params: { ALPHA, MIN_SAMPLE, SCALE, PER_FEATURE_CAP, TOTAL_CAP },
        note: total < 20
            ? 'Sparse outcome data — adjustments are intentionally tiny until more applications resolve.'
            : 'Adjustments active.',
    };
    return { meta, features };
}

function writeWeights(weights) {
    fs.writeFileSync(WEIGHTS_PATH, JSON.stringify(weights, null, 2), 'utf8');
}

// ─── SCORING ───────────────────────────────────────────────────────────────
let _cache = null, _cacheMtime = 0;
function loadWeights() {
    try {
        const stat = fs.statSync(WEIGHTS_PATH);
        if (_cache && stat.mtimeMs === _cacheMtime) return _cache;
        _cache = JSON.parse(fs.readFileSync(WEIGHTS_PATH, 'utf8'));
        _cacheMtime = stat.mtimeMs;
        return _cache;
    } catch {
        return null;   // no weights yet → zero behaviour change
    }
}

// The bounded learned adjustment for a job. Pure + side-effect-free; returns 0
// when there are no weights, so the scorer behaves exactly as before until the
// first `node learn.js` run.
function scoreBonus(job) {
    const w = loadWeights();
    if (!w || !w.features) return 0;
    let bonus = 0;
    for (const f of featuresFor(job)) {
        const e = w.features[f];
        if (e) bonus += e.bonus;
    }
    return clamp(Math.round(bonus), -TOTAL_CAP, TOTAL_CAP);
}

// ─── REPORT ──────────────────────────────────────────────────────────────
function printReport(weights) {
    const m = weights.meta;
    console.log('\n═══ LEARNED SCORER ═══');
    console.log(`  Applications analysed: ${m.applications}  |  responded: ${m.responded} (${m.response_rate}%)  |  positive (reply/OA/interview): ${m.positive}`);
    console.log(`  ${m.note}`);
    const entries = Object.entries(weights.features).sort((a, b) => b[1].bonus - a[1].bonus);
    if (!entries.length) {
        console.log('  No feature has enough evidence to adjust scores yet.');
        return;
    }
    const pad = (s, n) => String(s).padEnd(n);
    console.log(`\n  ${pad('feature', 34)} ${pad('n', 4)} ${pad('resp', 5)} ${pad('pos', 4)} ${pad('lift', 6)} bonus`);
    for (const [f, e] of entries) {
        const sign = e.bonus > 0 ? '+' : '';
        console.log(`  ${pad(f, 34)} ${pad(e.n, 4)} ${pad(e.responded, 5)} ${pad(e.positive, 4)} ${pad(e.lift + 'x', 6)} ${sign}${e.bonus}`);
    }
}

module.exports = { featuresFor, computeWeights, writeWeights, loadWeights, scoreBonus, WEIGHTS_PATH };

// ─── CLI ───────────────────────────────────────────────────────────────────
if (require.main === module) {
    const dryRun = process.argv.includes('--dry-run');
    const weights = computeWeights();
    printReport(weights);
    if (dryRun) {
        console.log('\n[learn] --dry-run: weights NOT written.');
    } else {
        writeWeights(weights);
        console.log(`\n[learn] Wrote ${Object.keys(weights.features).length} feature weight(s) → ${WEIGHTS_PATH}`);
    }
}
