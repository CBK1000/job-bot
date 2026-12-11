// lock.js — one shared single-instance lock for everything that drives the browser
// (daily_run.js and fast_apply.js). The submitters share ONE Chrome profile, so two
// pipelines at once would fight over it. A lock left behind by a dead process is ignored.
const fs = require('fs');
const path = require('path');
const LOCK_FILE = require('./paths').p('logs', 'daily.lock');

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

function holder() {
    try {
        const cur = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
        if (cur && cur.pid && pidAlive(cur.pid)) return cur;
    } catch {}
    return null;
}
function acquire(owner) {
    fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
    const cur = holder();
    if (cur && cur.pid !== process.pid) return false;
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, owner: owner || 'unknown', since: new Date().toISOString() }));
    return true;
}
function release() {
    try { const cur = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); if (cur.pid === process.pid) fs.unlinkSync(LOCK_FILE); } catch {}
}
module.exports = { acquire, release, holder, LOCK_FILE };
