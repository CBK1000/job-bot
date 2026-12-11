require('./paths');
// run_ingest.js — CLI that fetches all sources, scores, and upserts into SQLite
require('dotenv').config();
const db = require('./db');
const config = require('./config');
const { scoreJob } = require('./filter');

const SOURCES = [
    require('./ingesters/remoteok'),
    require('./ingesters/remotive'),
    require('./ingesters/weworkremotely'),
    require('./ingesters/greenhouse'),
    require('./ingesters/lever'),
    require('./ingesters/ashby'),
    require('./ingesters/smartrecruiters'),
    require('./ingesters/recruitee'),
    require('./ingesters/jobicy'),
    require('./ingesters/arbeitnow'),
    require('./ingesters/hackernews'),
];

function log(...args) { console.log(`[${new Date().toISOString()}]`, ...args); }

async function ingestAll() {
    log('Starting ingest run...');
    let grandTotal = 0;
    let grandKept = 0;
    let grandNew = 0;

    for (const src of SOURCES) {
        if (!config.sources[src.name]) {
            log(`  skip ${src.name} (disabled in config)`);
            continue;
        }
        const started = Date.now();
        let jobs = [];
        try {
            jobs = await src.fetch();
        } catch (e) {
            log(`  ✗ ${src.name} failed: ${e.message}`);
            continue;
        }
        const ms = Date.now() - started;

        let kept = 0, written = 0;
        for (const j of jobs) {
            const s = scoreJob(j);
            // Skip obvious hard excludes
            if (!s.passes) continue;
            kept++;
            const before = db.db.prepare('SELECT id FROM jobs WHERE source = ? AND external_id = ?').get(j.source, String(j.external_id));
            const wasNew = !before;
            db.upsertJob({ ...j, score: s.score, matched_terms: s.matched_terms });
            if (wasNew) written++;
        }

        grandTotal += jobs.length;
        grandKept += kept;
        grandNew += written;
        log(`  ✓ ${src.name.padEnd(12)} fetched=${String(jobs.length).padStart(5)} kept=${String(kept).padStart(5)} new=${String(written).padStart(4)}  (${ms}ms)`);
    }

    log(`Totals: fetched=${grandTotal} kept=${grandKept} new=${grandNew}`);
    return { grandTotal, grandKept, grandNew };
}

async function showStats() {
    const s = db.stats(config.minScore);
    console.log('\n── Job DB Stats ──────────────────────────────');
    console.log(`  Total jobs:    ${s.overall.total || 0}`);
    console.log(`  Passing filter: ${s.overall.passing || 0}  (minScore=${config.minScore})`);
    console.log(`  First seen:    ${s.overall.earliest || '-'}`);
    console.log(`  Last seen:     ${s.overall.latest || '-'}`);
    console.log('\n  By source:');
    for (const row of s.bySource) console.log(`    ${row.source.padEnd(12)} ${row.n}`);
    console.log('\n  By status:');
    for (const row of s.byStatus) console.log(`    ${row.status.padEnd(12)} ${row.n}`);
    console.log('');
}

async function main() {
    const args = process.argv.slice(2);
    if (args.includes('--stats')) {
        await showStats();
        return;
    }
    if (args.includes('--reset')) {
        console.log('Resetting jobs table...');
        db.reset();
        console.log('Done.');
        return;
    }
    await ingestAll();
    await showStats();
}

// Allow importing ingestAll from run_auto.js
module.exports = { runAll: ingestAll };

// Only run main() when executed directly
if (require.main === module) {
    main().catch(e => { console.error(e); process.exit(1); });
}
