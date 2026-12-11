#!/usr/bin/env node
// watch.js — Fast-apply supervisor.
//
// The daily batch means a job posted at 9am isn't applied to until the next
// run. Early applications convert meaningfully better (recruiters often review
// in the order received), so this runs the pipeline on a SHORT interval: each
// cycle ingests fresh jobs, tailors + submits the newest high-score direct-ATS
// ones (small batch), and refreshes the reply funnel.
//
// Cycles run SEQUENTIALLY — the submitters share one Chrome profile, so two
// overlapping runs would deadlock on the profile lock. We wait for each cycle
// to finish, then sleep `--interval` minutes before the next. Effective
// latency for a fresh posting ≈ interval + cycle time (tighten --interval to
// shrink it). Ctrl+C stops cleanly after the current cycle.
//
// Usage:
//   node watch.js                          # 15-min gap, 8 apps/cycle, direct-ATS, score>=70
//   node watch.js --interval 10 --limit 12
//   node watch.js --once                   # one cycle then exit
//   node watch.js --once --dry-run         # print what it WOULD run, spawn nothing
const { spawn } = require('child_process');
const config = require('./config');

const args = process.argv.slice(2);
function flag(name, def) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; }
const intervalMin = Math.max(1, parseInt(flag('--interval', '15'), 10) || 15);
const limit = Math.max(1, parseInt(flag('--limit', '8'), 10) || 8);
const minScore = flag('--min-score', '70');
const once = args.includes('--once');
const dryRun = args.includes('--dry-run');
// Skip link-out aggregators by default — fast-apply is about the direct-ATS
// core (greenhouse / lever / ashby / recruitee / workable) where we can submit.
// Shares the one list in config.linkOutAggregators with run_auto.js (+ the
// SmartRecruiters DataDome skip), so the two stay in sync.
const skipSources = flag('--skip-sources', ['smartrecruiters', ...(config.linkOutAggregators || [])].join(','));

let cycle = 0;
let stop = false;
process.on('SIGINT', () => { console.log('\n[watch] Stop requested — finishing current cycle then exiting…'); stop = true; });

function runCycle() {
    return new Promise((resolve) => {
        cycle++;
        const env = { ...process.env, SKIP_SOURCES: skipSources, AUTO_MIN_SCORE: String(minScore) };
        const cmd = `SKIP_SOURCES=${skipSources} AUTO_MIN_SCORE=${minScore} node run_auto.js --limit ${limit}`;
        console.log(`\n╔══ FAST-APPLY CYCLE ${cycle} @ ${new Date().toISOString()} ══╗`);
        if (dryRun) {
            console.log(`[watch] (dry-run) would spawn: ${cmd}`);
            return resolve(0);
        }
        const child = spawn('node', ['run_auto.js', '--limit', String(limit)], { stdio: 'inherit', env, cwd: __dirname });
        child.on('exit', (code) => { console.log(`[watch] cycle ${cycle} exited (code ${code})`); resolve(code); });
        child.on('error', (e) => { console.error(`[watch] spawn error: ${e.message}`); resolve(1); });
    });
}

async function main() {
    console.log(`[watch] Fast-apply supervisor — interval ${intervalMin}m | ${limit} apps/cycle | score>=${minScore}${dryRun ? ' | DRY-RUN' : ''}`);
    console.log(`[watch] Direct-ATS only (skipping: ${skipSources})`);
    do {
        await runCycle();
        if (once || stop) break;
        console.log(`[watch] Sleeping ${intervalMin} min until next cycle (Ctrl+C to stop)…`);
        for (let i = 0; i < intervalMin * 60 && !stop; i++) await new Promise(r => setTimeout(r, 1000));
    } while (!stop);
    console.log('[watch] Supervisor stopped.');
}

main();
