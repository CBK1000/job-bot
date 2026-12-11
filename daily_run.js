#!/usr/bin/env node
// daily_run.js — resilient daily supervisor.
//
// Replaces the old single `node run_auto.js --limit 8` call. It keeps working
// through the day's applications and survives crashes:
//
//   * Runs the pipeline in ROUNDS (run_auto.js, then run_lowskill.js) until the
//     day's cap is reached or there is nothing left worth applying to.
//   * If a round crashes, hangs (watchdog) or loses the network, it cleans up
//     any orphan Chrome and retries with backoff instead of giving up.
//   * Progress lives in logs/daily-state.json. If the laptop dies mid-run, the
//     next start (scheduled task repeats every 30 min, plus at logon) RESUMES the
//     same day: it keeps the applied count and skips finished work. Each job's
//     status is saved in jobs.db the moment it changes, so nothing is redone.
//   * Only one supervisor runs at a time (logs/daily.lock, stale locks ignored).
//
// Exit code 0  = today's run is finished (state.done). Non-zero = unfinished;
// the scheduler will start it again.
//
// Tunables (env or .env): DAILY_CAP (default 120 applications), ROUND_LIMIT (40
// new jobs tailored per round), MAX_ROUNDS (8), MAX_CRASHES (6),
// ROUND_TIMEOUT_MIN (150), MAX_APPS_PER_COMPANY (2, used by run_auto.js).

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = __dirname;
const LOGS = require('./paths').p('logs');
const REPORTS = require('./paths').p('reports');
const STATE_FILE = path.join(LOGS, 'daily-state.json');
const LOCK_FILE = path.join(LOGS, 'daily.lock');

const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };
const DAILY_CAP = int(process.env.DAILY_CAP, 200);
const ROUND_LIMIT = int(process.env.ROUND_LIMIT, 40);
const MAX_ROUNDS = int(process.env.MAX_ROUNDS, 12);
const MAX_CRASHES = int(process.env.MAX_CRASHES, 6);
const ROUND_TIMEOUT_MS = int(process.env.ROUND_TIMEOUT_MIN, 150) * 60 * 1000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const log = (...a) => console.log(`[${stamp()}] [daily]`, ...a);
const today = () => { const d = new Date(); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };

fs.mkdirSync(LOGS, { recursive: true });

// ── single-instance lock (shared with fast_apply.js) ─────────────────────
const lock = require('./lock');
const acquireLock = () => lock.acquire('daily_run');
const releaseLock = () => lock.release();

// The day's applied count comes from the database (applied now minus applied at the start of the day),
// not from round reports: a crashed or killed round writes no report but its submissions are real.
function countApplied() {
    try {
        const { DatabaseSync } = require('node:sqlite');
        const d = new DatabaseSync(require('./paths').dbPath, { readOnly: true });
        const n = d.prepare("SELECT COUNT(*) c FROM jobs WHERE status IN ('applied','acknowledged','interview','rejected')").get().c;
        d.close();
        return n;
    } catch { return null; }
}
function syncApplied(state) {
    const n = countApplied();
    if (n == null) return;
    if (state.baseline == null) state.baseline = n;
    state.applied = Math.max(state.applied || 0, n - state.baseline);
}

// ── resumable state ─────────────────────────────────────────────────────
function loadState() {
    try {
        const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        if (s.date === today()) return s;
    } catch {}
    return { date: today(), baseline: countApplied(), applied: 0, rounds: 0, emptyRounds: 0, crashes: 0, lowskillDone: false, lowskillTries: 0, done: false, startedAt: new Date().toISOString() };
}
function saveState(s) { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }

// ── helpers ─────────────────────────────────────────────────────────────
function killOrphanChrome() {
    if (process.platform !== 'win32') return;
    try {
        const marker = require('./paths').p('.chrome-profile').replace(/'/g, "''");
        execFileSync('powershell.exe', ['-NoProfile', '-Command',
            `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${marker}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
            { stdio: 'ignore', timeout: 20000 });
    } catch {}
}
function killTree(child) {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { try { child.kill('SIGKILL'); } catch {} }
}

function runScript(script, args) {
    return new Promise(resolve => {
        const startedMs = Date.now();
        const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, stdio: 'inherit', env: process.env });
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; log(`${script} exceeded ${ROUND_TIMEOUT_MS / 60000} min — killing it`); killTree(child); }, ROUND_TIMEOUT_MS);
        child.on('exit', code => { clearTimeout(timer); resolve({ code: timedOut ? 124 : code, startedMs, timedOut }); });
        child.on('error', e => { clearTimeout(timer); log(`spawn error: ${e.message}`); resolve({ code: 1, startedMs }); });
    });
}

function newestReportSince(ms) {
    try {
        const files = fs.readdirSync(REPORTS).filter(f => /^run-.*\.json$/.test(f))
            .map(f => ({ f, t: fs.statSync(path.join(REPORTS, f)).mtimeMs })).filter(x => x.t >= ms - 2000).sort((a, b) => b.t - a.t);
        if (!files.length) return null;
        return JSON.parse(fs.readFileSync(path.join(REPORTS, files[0].f), 'utf8'));
    } catch { return null; }
}

async function main() {
    if (!acquireLock()) { log('another daily run is already active — exiting'); process.exit(3); }
    process.on('exit', releaseLock);
    process.on('SIGINT', () => { releaseLock(); process.exit(130); });
    process.on('SIGTERM', () => { releaseLock(); process.exit(143); });

    const state = loadState();
    if (state.done) { log(`today (${state.date}) already finished: ${state.applied} applied over ${state.rounds} rounds`); return process.exit(0); }
    log(`start/resume ${state.date}: applied so far ${state.applied}, rounds ${state.rounds}, crashes ${state.crashes} | cap ${DAILY_CAP}, ${ROUND_LIMIT} jobs/round`);
    // A cooled-down supervisor gets a fresh crash budget so "retry until completed" really holds.
    if (state.crashes >= MAX_CRASHES && Date.now() - (state.lastCrashAt || 0) > 60 * 60 * 1000) { log('crash budget reset after 60 min cool-down'); state.crashes = 0; }
    killOrphanChrome(); // leftovers from a previous crash would block the browser profile

    // ── main pipeline rounds ───────────────────────────────────────────
    while (state.applied < DAILY_CAP && state.rounds < MAX_ROUNDS && state.emptyRounds < 2) {
        if (state.crashes >= MAX_CRASHES) { log(`too many crashes today (${state.crashes}) — leaving unfinished; scheduler will retry later`); saveState(state); return process.exit(1); }

        const roundNo = state.rounds + 1;
        log(`── round ${roundNo}/${MAX_ROUNDS} (limit ${ROUND_LIMIT}, applied ${state.applied}/${DAILY_CAP}) ──`);
        // Ingest only on the first round of the day; later rounds reuse the fresh pool.
        const args = ['--limit', String(Math.min(ROUND_LIMIT, DAILY_CAP - state.applied + 10))];
        if (state.rounds > 0) args.push('--skip-ingest');
        const res = await runScript('run_auto.js', args);

        if (res.code !== 0) {
            state.crashes++;
            state.lastCrashAt = Date.now();
            syncApplied(state);
            const wait = Math.min(300, 30 * state.crashes) * 1000;
            log(`round crashed/failed (exit ${res.code}${res.timedOut ? ', watchdog' : ''}); crash ${state.crashes}/${MAX_CRASHES}; cleaning up and retrying in ${wait / 1000}s`);
            saveState(state);
            killOrphanChrome();
            await sleep(wait);
            continue; // resume: statuses already in the DB, so finished work is not redone
        }

        const rep = newestReportSince(res.startedMs);
        const applied = rep && rep.submitted ? (rep.submitted.success || 0) : 0;
        const touched = rep ? ((rep.jobs || []).length + (rep.tailored ? rep.tailored.success + rep.tailored.cached : 0)) : 0;
        state.rounds = roundNo;
        syncApplied(state);
        state.emptyRounds = applied === 0 ? state.emptyRounds + 1 : 0; // two rounds in a row with no application = nothing left / pipeline stuck
        saveState(state);
        log(`round ${roundNo} done: +${applied} applied (day total ${state.applied}); jobs touched ${touched}`);

        if (rep && rep.networkDown) { log('network was down during the round — waiting 5 min'); await sleep(5 * 60 * 1000); state.emptyRounds = Math.max(0, state.emptyRounds - 1); }
        await sleep(20 * 1000);
    }

    // ── low-skill / clerical pass (chained once per day, safe to repeat) ─
    if (!state.lowskillDone && state.lowskillTries < 3) {
        state.lowskillTries++;
        log('── low-skill / flexible-remote pass ──');
        const res = await runScript('run_lowskill.js', []);
        if (res.code === 0) { state.lowskillDone = true; }
        else { killOrphanChrome(); log(`low-skill pass exited ${res.code} (try ${state.lowskillTries}/3)`); }
        saveState(state);
        if (!state.lowskillDone && state.lowskillTries < 3) { await sleep(60 * 1000); }
        if (!state.lowskillDone) { log('low-skill pass unfinished — scheduler will retry'); return process.exit(1); }
    }

    // ── outreach drafts for referrals / direct contact (best-effort, never blocks the day) ──
    try { log('── outreach drafts ──'); await runScript('outreach.js', []); await runScript('outreach_digest.js', []); } catch (e) { log('outreach skipped: ' + e.message); }

    syncApplied(state);
    state.done = true;
    state.finishedAt = new Date().toISOString();
    saveState(state);
    // The "done today" marker is written HERE, only when the whole day truly finished, so a killed
    // or crashed supervisor can never make later triggers think the day is complete.
    try { fs.writeFileSync(path.join(LOGS, 'last-auto-run.txt'), state.date + String.fromCharCode(10)); } catch {}
    log(`FINISHED ${state.date}: ${state.applied} applied across ${state.rounds} rounds, ${state.crashes} recovered crash(es)`);

    // ── daily summary alert (toast + email) ──
    try {
        const db = require('./db');
        const c = {};
        for (const r of db.db.prepare('select status, count(*) n from jobs group by status').all()) c[r.status] = r.n;
        await require('./notify').notify(
            `Job Bot finished: ${state.applied} applied today`,
            `Rounds ${state.rounds}, recovered crashes ${state.crashes}. Totals: applied ${c.applied || 0}, interview ${c.interview || 0}, acknowledged ${c.acknowledged || 0}, manual_review ${c.manual_review || 0} (finish these by hand), submit_failed ${c.submit_failed || 0}. Outreach to-do: outreach/INDEX.md`);
    } catch (e) { log('summary alert failed: ' + e.message); }
    process.exit(0);
}

main().catch(e => { console.error('[daily] fatal:', e); releaseLock(); process.exit(1); });
