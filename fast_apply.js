#!/usr/bin/env node
// fast_apply.js — one fast-apply cycle, run every 30 min by the JobBotFastApply task.
//
// Purpose: apply to NEW postings within ~30 min of them appearing (early applications
// get read first). It only does work once today's daily run has FINISHED, and it shares
// lock.js with daily_run.js, so the two can never drive the browser at the same time.
//
// It also doubles as the watchdog: if the daily run has not finished by the evening and
// nothing is running, it raises a "stalled" alert (once per day).
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const lock = require('./lock');
const { notify } = require('./notify');

const ROOT = __dirname;
const STATE_FILE = require('./paths').p('logs', 'daily-state.json');
const FAST_LIMIT = parseInt(process.env.FAST_LIMIT || '12', 10);
const FAST_MIN_SCORE = process.env.FAST_MIN_SCORE || '60';
const STALL_HOUR = parseInt(process.env.STALL_ALERT_HOUR || '16', 10);   // local hour
const CYCLE_TIMEOUT_MS = 75 * 60 * 1000;

const pad = n => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const log = (...a) => console.log(`[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] [fast]`, ...a);

function readState() { try { const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); return s.date === today() ? s : null; } catch { return null; } }

async function watchdog(state) {
    if (new Date().getHours() < STALL_HOUR) return;
    if (state && state.done) return;
    if (lock.holder()) return; // something is actively running
    const flag = require('./paths').p('logs', `stalled-alert-${today()}.flag`);
    if (fs.existsSync(flag)) return;
    fs.writeFileSync(flag, '1');
    await notify('Job Bot has not finished today', state
        ? `Applied ${state.applied}, rounds ${state.rounds}, crashes ${state.crashes}. Nothing is running now; the scheduler will keep retrying. Check logs/${today()}.log.`
        : `No run has started today. Is the laptop on and logged in? Check logs/${today()}.log.`);
}

async function main() {
    const state = readState();
    await watchdog(state);
    if (!state || !state.done) { log('daily run not finished yet — nothing to do'); return; }
    if (!lock.acquire('fast_apply')) { log('another run holds the lock — skipping this cycle'); return; }
    process.on('exit', () => lock.release());
    log(`cycle start (limit ${FAST_LIMIT}, min score ${FAST_MIN_SCORE})`);
    await new Promise(resolve => {
        const env = { ...process.env, AUTO_MIN_SCORE: FAST_MIN_SCORE };
        const child = spawn(process.execPath, ['run_auto.js', '--limit', String(FAST_LIMIT)], { cwd: ROOT, stdio: 'inherit', env });
        const t = setTimeout(() => { log('cycle timed out — killing'); try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} }, CYCLE_TIMEOUT_MS);
        child.on('exit', code => { clearTimeout(t); log(`cycle finished (exit ${code})`); resolve(); });
        child.on('error', e => { clearTimeout(t); log('spawn error ' + e.message); resolve(); });
    });
    lock.release();
}

main().catch(e => { console.error('[fast] fatal', e); lock.release(); process.exit(1); });
