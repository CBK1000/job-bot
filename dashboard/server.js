// dashboard/server.js — minimal Express dashboard
const path = require('path');
const express = require('express');
const db = require('../db');
const config = require('../config');
const tailor = require('../tailor');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

// Serve generated CVs/letters statically
app.use('/output', express.static(tailor.OUTPUT_DIR));

// ─── ROUTES ────────────────────────────────────────────────────────────

// Main page — renders the HTML shell; the list is populated via /api/jobs
app.get('/', (_req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'index.html'));
});

// List jobs (filterable)
app.get('/api/jobs', (req, res) => {
    const status = req.query.status || null;
    const minScore = parseInt(req.query.min || config.minScore, 10) || 0;
    const limit = Math.min(parseInt(req.query.limit || '300', 10), 1000);
    const rows = db.getJobs({ status, minScore, limit });
    res.json(rows);
});

// Stats
app.get('/api/stats', (_req, res) => {
    res.json(db.stats(config.minScore));
});

// Update status
app.post('/api/jobs/:id/status', (req, res) => {
    const id = parseInt(req.params.id, 10);
    const { status } = req.body;
    const allowed = ['new', 'interested', 'skipped', 'drafted', 'approved', 'applied', 'replied', 'rejected', 'interview', 'manual_review', 'submit_failed'];
    if (!allowed.includes(status)) return res.status(400).json({ error: 'bad status' });
    db.setStatus(id, status);
    res.json({ ok: true });
});

// Update notes
app.post('/api/jobs/:id/notes', (req, res) => {
    const id = parseInt(req.params.id, 10);
    db.setNotes(id, String(req.body.notes || ''));
    res.json({ ok: true });
});

// ─── TAILOR (Phase 2) ──────────────────────────────────────────────────

// Fetch cached tailor output for a job (fast, no Gemini call)
app.get('/api/jobs/:id/tailor', (req, res) => {
    const id = parseInt(req.params.id, 10);
    const cached = tailor.loadOutputs(id);
    if (!cached) return res.json({ cached: false });
    res.json({ cached: true, ...cached });
});

// Generate (or regenerate) tailored CV + cover letter via Gemini
app.post('/api/jobs/:id/tailor', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const force = !!(req.body && req.body.force);
    try {
        const result = await tailor.tailorJob(id, { force });
        res.json({ ok: true, ...result });
    } catch (e) {
        console.error('[tailor]', e.message);
        res.status(500).json({ ok: false, error: e.message });
    }
});

function start() {
    const port = parseInt(process.env.DASHBOARD_PORT || '3737', 10);
    app.listen(port, () => {
        console.log(`\n  Job Bot dashboard running: http://localhost:${port}\n`);
    });
}

module.exports = { app, start };
