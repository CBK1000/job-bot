// db.js — SQLite schema + helpers for Job Bot
// Uses node:sqlite (built-in to Node 22+), so no native compilation needed.
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = require('./paths').dbPath;
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
// Wait up to 5s for a lock instead of throwing SQLITE_BUSY — lets the reply
// tracker, scheduled task, and a manual run touch jobs.db concurrently.
db.exec('PRAGMA busy_timeout = 5000');

// ─── SCHEMA ────────────────────────────────────────────────────────────
db.exec(`
CREATE TABLE IF NOT EXISTS jobs (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    source          TEXT NOT NULL,       -- remoteok | remotive | wwr | greenhouse | lever
    external_id     TEXT NOT NULL,       -- stable id from source
    url             TEXT NOT NULL,
    title           TEXT NOT NULL,
    company         TEXT,
    location        TEXT,
    remote          INTEGER DEFAULT 0,   -- 0/1
    description     TEXT,                -- plain text summary
    tags            TEXT,                -- comma-separated
    posted_at       TEXT,                -- ISO
    first_seen      TEXT NOT NULL,       -- ISO
    last_seen       TEXT NOT NULL,       -- ISO
    score           INTEGER DEFAULT 0,
    matched_terms   TEXT,                -- comma-separated hits
    status          TEXT DEFAULT 'new',  -- new | interested | skipped | drafted | approved | applied | replied | rejected | interview
    notes           TEXT,
    UNIQUE(source, external_id)
);

CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_score ON jobs(score);
CREATE INDEX IF NOT EXISTS idx_jobs_first_seen ON jobs(first_seen);
`);

// ─── STATEMENTS ────────────────────────────────────────────────────────
const stmtUpsert = db.prepare(`
INSERT INTO jobs (source, external_id, url, title, company, location, remote,
                  description, tags, posted_at, first_seen, last_seen, score, matched_terms)
VALUES (@source, @external_id, @url, @title, @company, @location, @remote,
        @description, @tags, @posted_at, @first_seen, @last_seen, @score, @matched_terms)
ON CONFLICT(source, external_id) DO UPDATE SET
    last_seen = excluded.last_seen,
    score = excluded.score,
    matched_terms = excluded.matched_terms,
    description = excluded.description,
    tags = excluded.tags
`);

const stmtGetByStatus = db.prepare(`
SELECT * FROM jobs
WHERE status = ? AND score >= ?
ORDER BY score DESC, first_seen DESC
LIMIT ?
`);

const stmtGetByStatusAndSource = db.prepare(`
SELECT * FROM jobs
WHERE status = ? AND source = ? AND score >= ?
ORDER BY score DESC, first_seen DESC
LIMIT ?
`);

const stmtListSources = db.prepare(`
SELECT DISTINCT source FROM jobs WHERE status = ? AND score >= ?
`);

const stmtGetAll = db.prepare(`
SELECT * FROM jobs
WHERE score >= ?
ORDER BY score DESC, first_seen DESC
LIMIT ?
`);

const stmtSetStatus = db.prepare(`UPDATE jobs SET status = ? WHERE id = ?`);
const stmtSetNotes = db.prepare(`UPDATE jobs SET notes = ? WHERE id = ?`);
const stmtCountByStatus = db.prepare(`SELECT status, COUNT(*) as n FROM jobs GROUP BY status`);
const stmtCountBySource = db.prepare(`SELECT source, COUNT(*) as n FROM jobs GROUP BY source`);
const stmtStats = db.prepare(`
SELECT
    COUNT(*) as total,
    SUM(CASE WHEN score >= ? THEN 1 ELSE 0 END) as passing,
    MIN(first_seen) as earliest,
    MAX(last_seen) as latest
FROM jobs
`);

// ─── PUBLIC API ────────────────────────────────────────────────────────
function upsertJob(job) {
    const now = new Date().toISOString();
    const row = {
        source: job.source,
        external_id: String(job.external_id),
        url: job.url,
        title: job.title || '(no title)',
        company: job.company || '',
        location: job.location || '',
        remote: job.remote ? 1 : 0,
        description: (job.description || '').slice(0, 20000),
        tags: (job.tags || []).join(','),
        posted_at: job.posted_at || null,
        first_seen: now,
        last_seen: now,
        score: job.score || 0,
        matched_terms: (job.matched_terms || []).join(','),
    };
    const result = stmtUpsert.run(row);
    return result.changes > 0;
}

function getJobs({ status = null, minScore = 0, limit = 500, source = null } = {}) {
    if (status && source) return stmtGetByStatusAndSource.all(status, source, minScore, limit);
    if (status) return stmtGetByStatus.all(status, minScore, limit);
    return stmtGetAll.all(minScore, limit);
}

function listActiveSources({ status = 'new', minScore = 0 } = {}) {
    return stmtListSources.all(status, minScore).map(r => r.source);
}

function setStatus(id, status) {
    return stmtSetStatus.run(status, id);
}

function setNotes(id, notes) {
    return stmtSetNotes.run(notes, id);
}

function stats(minScore = 0) {
    const overall = stmtStats.get(minScore);
    const byStatus = stmtCountByStatus.all();
    const bySource = stmtCountBySource.all();
    return { overall, byStatus, bySource };
}

function reset() {
    db.exec('DELETE FROM jobs');
}

module.exports = {
    db,
    upsertJob,
    getJobs,
    listActiveSources,
    setStatus,
    setNotes,
    stats,
    reset,
};
