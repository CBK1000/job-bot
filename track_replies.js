#!/usr/bin/env node
require('./paths');
// track_replies.js — Close the loop: read the inbox, match emails to the jobs
// we applied to, classify the outcome, and build a real conversion funnel.
//
// The bot was "open-loop": it fired applications and never learned what
// happened. This reads Gmail (same IMAP creds as the verification-code step),
// matches each message to an applied job by company, classifies it
// (acknowledged / rejected / interview / assessment / reply), records it in an
// email_events table, and advances the job's status. Re-runnable + idempotent
// (dedupes on IMAP uid).
//
// Usage:
//   node track_replies.js                 # scan last 30 days, update statuses
//   node track_replies.js --days 60       # wider window
//   node track_replies.js --dry-run       # classify + report, change nothing
//
// No browser — safe to run while an auto-apply batch is going.

require('dotenv').config();
const { ImapFlow } = require('imapflow');
const { db } = require('./db');

const IMAP_HOST = process.env.IMAP_HOST || 'imap.gmail.com';
const IMAP_PORT = parseInt(process.env.IMAP_PORT || '993', 10);
const IMAP_USER = process.env.IMAP_USER || process.env.SMTP_USER;
const IMAP_PASS = (process.env.IMAP_PASS || process.env.SMTP_PASS || '').replace(/\s+/g, '');

// Statuses that represent "we already applied" — the only jobs an inbound
// email can be matched to, and the only ones whose status we may advance.
const APPLIED_FAMILY = ['applied', 'acknowledged', 'replied', 'assessment', 'interview', 'rejected'];

// Funnel rank — we only ever advance a job forward (a later acknowledgement
// must not downgrade an interview). Rejection ranks highest so it sticks.
const RANK = { applied: 1, acknowledged: 2, replied: 3, assessment: 4, interview: 5, rejected: 6 };

// Generic sender domains that don't identify the employer — for these we rely
// on the subject/body (which usually says "Your application to <Company>").
const GENERIC_DOMAINS = /(gmail|googlemail|outlook|hotmail|yahoo|icloud|proton|greenhouse|grnh|lever|ashbyhq|workday|myworkday|icims|smartrecruiters|workable|recruitee|teamtailor|bamboohr|jobvite|hire|notifications?|no-?reply|mail|email|notify|talent|recruiting|jobs|careers)\./i;

// ─── SCHEMA (self-contained; uses the shared db handle) ───────────────────
db.exec(`
CREATE TABLE IF NOT EXISTS email_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    uid          TEXT UNIQUE,        -- "<uidvalidity>:<uid>" for idempotency
    job_id       INTEGER,            -- matched applied job (NULL if unmatched)
    company      TEXT,               -- matched company
    from_addr    TEXT,
    subject      TEXT,
    category     TEXT,               -- acknowledged|rejected|interview|assessment|reply|other
    snippet      TEXT,
    received_at  TEXT,               -- ISO from envelope date
    created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ee_job ON email_events(job_id);
CREATE INDEX IF NOT EXISTS idx_ee_cat ON email_events(category);
`);

const stmtSeen = db.prepare('SELECT 1 FROM email_events WHERE uid = ?');
const stmtInsertEvent = db.prepare(`
INSERT OR IGNORE INTO email_events (uid, job_id, company, from_addr, subject, category, snippet, received_at, created_at)
VALUES (@uid, @job_id, @company, @from_addr, @subject, @category, @snippet, @received_at, @created_at)`);
const stmtAppliedFamily = db.prepare(
    `SELECT id, company, title, url, status, notes FROM jobs WHERE status IN (${APPLIED_FAMILY.map(() => '?').join(',')})`
);
const stmtSetStatus = db.prepare('UPDATE jobs SET status = ? WHERE id = ?');
const stmtAppendNote = db.prepare('UPDATE jobs SET notes = ? WHERE id = ?');

// ─── TEXT HELPERS ─────────────────────────────────────────────────────────
function stripHtml(s) {
    return String(s || '')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/=\r?\n/g, '')
        .replace(/=3D/g, '=')
        .replace(/&[a-z#0-9]+;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// Normalize a company name for matching: lowercase, drop punctuation and the
// usual legal/tech suffixes that don't help identify the employer.
function normCompany(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\b(inc|llc|ltd|limited|corp|corporation|co|company|technologies|technology|tech|labs|lab|software|systems|group|holdings|global|io|ai|hq|the)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// Normalize a role title for overlap matching: drop seniority + ultra-generic
// role words so only DISTINCTIVE tokens remain (devops, observability,
// architect, wordpress…) — those are what disambiguate two roles at one company.
const TITLE_STOP = /\b(senior|sr|junior|jr|staff|principal|lead|associate|mid|level|entry|engineer|engineering|developer|dev|remote|hybrid|onsite|contract|contractor|freelance|fulltime|full|part|time|the|of|and|for|with|a|an|to|in|at|on|role|position|team|i|ii|iii|iv|v|m|f|d|x)\b/gi;
function normTitle(s) {
    return ' ' + String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(TITLE_STOP, ' ').replace(/\s+/g, ' ').trim() + ' ';
}
function titleTokens(s) {
    return [...new Set(normTitle(s).trim().split(' '))].filter(t => t.length >= 3);
}

// ─── CLASSIFY ─────────────────────────────────────────────────────────────
const RE_INTERVIEW = /\b(interview|phone screen|tech(nical)? screen|hiring manager (call|chat|conversation)|schedule (a |some )?(call|time|chat|meeting|conversation)|set ?up (a |some )?(call|time|chat|meeting)|find (a )?time|your availability|are you available|book (a )?(call|time|slot)|calendly|when (are|would) you|invite you to (an? )?(interview|call|conversation|chat)|like to (chat|talk|speak|meet|connect|schedule)|next (round|step|stage|conversation)|move you (forward|to the next)|first[- ]round|onsite|on[- ]site)\b/i;
const RE_ASSESSMENT = /\b(assessment|coding (challenge|test|exercise|assessment)|take[- ]?home|hackerrank|codility|codesignal|coderpad|karat|online (test|assessment)|technical (test|exercise|challenge)|complete (the |a |this )?(test|assessment|challenge|exercise)|skills? (test|assessment)|work sample)\b/i;
const RE_REJECT = /\b(unfortunately|regret to inform|not (be )?(moving|move|proceeding|proceed)|will not be (moving|proceeding|progress)|won'?t be (moving|proceeding)|decided (not to|to not|to move forward with other|to proceed with other)|other (candidates|applicants)|not (to )?(advance|progress|be advancing)|not (a |the )?(right )?(match|fit) (at this|for this|right now|at present)|position (has been|is now|was) filled|filled the (role|position)|no longer (under |being )?(consider|review)|not (be )?(selected|chosen)|not move forward with your)\b/i;
const RE_ACK = /\b(thank you for (your )?(applying|application|interest|submitting|your time)|thanks for (applying|your application|your interest|submitting)|we('| ?ve| have) received your application|your application (has been |was |is )?(received|submitted|under review)|application (was |has been )?(received|submitted)|successfully (submitted|applied|received)|we('| ?ll| will) (be in touch|review|get back|reach out)|currently reviewing|under review|we appreciate your (interest|application)|received your (application|submission))\b/i;

function classify(subject, bodyText, fromAddr) {
    const hay = (subject || '') + '  ' + (bodyText || '').slice(0, 4000);
    // Order matters: specific assessment tooling (HackerRank/take-home) wins
    // over the generic "next step" interview phrasing; rejection is checked
    // before acknowledgement so "thanks for applying, but unfortunately…"
    // lands as rejected, not acknowledged.
    if (/no-?reply|do-?not-?reply|donotreply/i.test(fromAddr || '') && /thank(s| you) for (your )?(applying|application|interest)|we('| ha)ve received your application/i.test(subject || '')) return 'acknowledged';
    if (RE_ASSESSMENT.test(hay)) return 'assessment';
    if (RE_INTERVIEW.test(hay)) return 'interview';
    if (RE_REJECT.test(hay)) return 'rejected';
    if (RE_ACK.test(hay)) return 'acknowledged';
    // A message from a human (not a no-reply automation) that mentions the
    // application but matches none of the buckets — treat as a real reply.
    if (!/no-?reply|do-?not-?reply|donotreply|notifications?@/i.test(fromAddr || '')) return 'reply';
    return 'other';
}

// ─── MATCH email → applied job ────────────────────────────────────────────
function buildJobIndex() {
    const jobs = stmtAppliedFamily.all(...APPLIED_FAMILY);
    // Most-recently-applied first (higher id ~ later) so ties prefer recent.
    jobs.sort((a, b) => b.id - a.id);
    return jobs.map(j => ({ ...j, norm: normCompany(j.company), titleToks: titleTokens(j.title) })).filter(j => j.norm.length >= 3);
}

function matchJob(email, jobIndex) {
    const fromName = email.fromName || '';
    const domain = (email.fromAddr.split('@')[1] || '');
    const domCo = GENERIC_DOMAINS.test(domain + '.') ? '' : normCompany(domain.split('.')[0]);
    const subjCompany = ' ' + normCompany(fromName + ' ' + email.subject) + ' ';
    const bodyCompany = ' ' + normCompany(email.body.slice(0, 1500)) + ' ';
    const titleHay = normTitle(email.subject + ' ' + email.body.slice(0, 250));

    // Score every applied-family job; require >=3 (company-in-subject, a domain
    // match, or a strong role-title overlap). Best score wins, so emails that
    // name the role land on the RIGHT job among several at one company.
    let best = null, bestScore = 0;
    for (const job of jobIndex) {
        const c = job.norm, token = c.split(' ')[0];
        let score = 0, coScore = 0;
        if (domCo && (domCo === c || (c.length >= 4 && domCo.includes(c)) || (domCo.length >= 4 && c.includes(domCo)))) score += 4;   // recruiter@company.com
        else if (token.length >= 4 && (subjCompany.includes(' ' + c + ' ') || subjCompany.includes(' ' + token + ' '))) score += 3;    // company in subject/from
        else if (token.length >= 4 && bodyCompany.includes(' ' + token + ' ')) score += 1;                                            // company only in body (weak)
        coScore = score; // the company must be named somewhere; a role-title overlap alone is not enough
        if (!coScore) continue;
        let overlap = 0;
        for (const t of job.titleToks) if (titleHay.includes(' ' + t + ' ')) overlap++;
        if (job.titleToks.length) {
            score += overlap * 2;
            if (overlap === job.titleToks.length && job.titleToks.length >= 2) score += 3;  // full role-title match
        }
        if (score > bestScore) { bestScore = score; best = job; }
    }
    return bestScore >= 3 ? best : null;
}

// ─── IMAP FETCH ───────────────────────────────────────────────────────────
async function fetchRecentEmails({ days = 30, max = 400 }) {
    if (!IMAP_USER || !IMAP_PASS) throw new Error('IMAP_USER / IMAP_PASS not set (use SMTP_USER + SMTP_PASS in .env)');
    const client = new ImapFlow({ host: IMAP_HOST, port: IMAP_PORT, secure: true, auth: { user: IMAP_USER, pass: IMAP_PASS }, logger: false });
    await client.connect();
    const out = [];
    const lock = await client.getMailboxLock('INBOX');
    try {
        const uidValidity = String(client.mailbox?.uidValidity || '0');
        const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
        let uids = await client.search({ since }, { uid: true });
        if (!uids || !uids.length) return out;
        uids.sort((a, b) => b - a);
        uids = uids.slice(0, max);
        // Streaming, pipelined fetch of the whole uid set in one command.
        for await (const msg of client.fetch(uids, { envelope: true, bodyParts: ['1', 'TEXT'] }, { uid: true })) {
            let body = '';
            try {
                if (msg.bodyParts instanceof Map) {
                    const p = msg.bodyParts.get('TEXT') || msg.bodyParts.get('1');
                    if (p) body = p.toString('utf8');
                }
            } catch {}
            const fromObj = (msg.envelope?.from || [])[0] || {};
            out.push({
                uidKey: `${uidValidity}:${msg.uid}`,
                fromAddr: fromObj.address || '',
                fromName: fromObj.name || '',
                subject: msg.envelope?.subject || '',
                body: stripHtml(body),
                date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : '',
            });
        }
    } finally {
        lock.release();
        try { await client.logout(); } catch {}
    }
    return out;
}

// ─── ORCHESTRATE ──────────────────────────────────────────────────────────
async function run({ days = 30, dryRun = false } = {}) {
    console.log(`\n═══ REPLY TRACKER — scanning last ${days} days ═══`);
    const jobIndex = buildJobIndex();
    console.log(`Applied-family jobs to match against: ${jobIndex.length}`);

    let emails;
    try {
        emails = await fetchRecentEmails({ days });
    } catch (e) {
        console.error(`✗ ${e.message}`);
        process.exitCode = 1;
        return;
    }
    console.log(`Fetched ${emails.length} inbox messages.\n`);

    const now = new Date().toISOString();
    // Projected status per applied-family job (current → updated this run), so
    // the funnel reflects this run even in --dry-run (nothing written to DB).
    const projected = new Map(jobIndex.map(j => [j.id, j.status]));
    const jobChanges = new Map(); // jobId → { company, title, from, to, count, subject }
    const tally = { matched: 0, newEvents: 0, byCat: {}, unmatchedJobish: 0 };

    const selfAddrs = [IMAP_USER, process.env.SMTP_USER, process.env.ALERT_EMAIL_TO].filter(Boolean).map(x => String(x).toLowerCase());
    for (const em of emails) {
        if (/^[Job Bot]/i.test(em.subject || '') || selfAddrs.includes(String(em.fromAddr).toLowerCase())) continue; // our own alerts / auto-replies
        const job = matchJob(em, jobIndex);
        const category = classify(em.subject, em.body, em.fromAddr);
        if (!job) {
            if (['interview', 'assessment', 'rejected', 'acknowledged', 'reply'].includes(category)) tally.unmatchedJobish++;
            continue;
        }
        tally.matched++;

        const alreadySeen = stmtSeen.get(em.uidKey);
        if (!alreadySeen) {
            tally.newEvents++;
            tally.byCat[category] = (tally.byCat[category] || 0) + 1;
            if (!dryRun && category === 'interview') { await require('./auto_reply').maybeReply(em, job); }
            if (!dryRun) {
                const snippet = (em.subject + ' — ' + em.body.slice(0, 160)).slice(0, 220);
                stmtInsertEvent.run({
                    uid: em.uidKey, job_id: job.id, company: job.company, from_addr: em.fromAddr,
                    subject: em.subject.slice(0, 300), category, snippet, received_at: em.date, created_at: now,
                });
            }
        }

        // Advance the projected status forward along the funnel (never downgrade).
        const target = category === 'reply' ? 'replied' : (category === 'other' ? null : category);
        const cur = projected.get(job.id) || 'applied';
        if (target && (RANK[target] || 0) > (RANK[cur] || 0)) {
            projected.set(job.id, target);
            const prev = jobChanges.get(job.id);
            jobChanges.set(job.id, {
                company: job.company, title: job.title,
                from: prev ? prev.from : cur, to: target,
                count: (prev ? prev.count : 0) + 1, subject: em.subject.slice(0, 70),
            });
        }
    }

    // Persist to DB (real run): one status update per job (final projected state).
    if (!dryRun) {
        for (const [id, c] of jobChanges) {
            stmtSetStatus.run(c.to, id);
            const job = jobIndex.find(j => j.id === id);
            const note = `${(job && job.notes) || ''}\n[reply ${now.slice(0, 10)}] ${c.to}: ${c.subject}`.trim();
            stmtAppendNote.run(note.slice(0, 2000), id);
        }
    }

    // ── Report ──
    console.log('─── MATCHES THIS RUN ───');
    console.log(`Matched messages: ${tally.matched} | new events: ${tally.newEvents}` + (dryRun ? ' (dry-run, nothing written)' : ''));
    if (Object.keys(tally.byCat).length) console.log(`New events by type: ${JSON.stringify(tally.byCat)}`);
    if (tally.unmatchedJobish) console.log(`(${tally.unmatchedJobish} job-ish emails unmatched — applied manually, or company/title mismatch)`);

    if (jobChanges.size) {
        console.log(`\n─── STATUS ${dryRun ? 'CHANGES (would apply)' : 'CHANGES'} ───`);
        for (const [id, c] of jobChanges) {
            // Alert on the replies that matter (interview / assessment / any human reply) — once, since the
            // status is persisted below and only forward moves appear here.
            if (!dryRun && ['interview', 'assessment', 'replied'].includes(c.to)) {
                try { require('./notify').notify(`${c.to.toUpperCase()}: ${c.company}`, `${c.title} — "${c.subject}"`); } catch {}
            }
            console.log(`  #${id} ${c.company} — ${c.title}`);
            console.log(`      ${c.from} → ${c.to.toUpperCase()}${c.count > 1 ? ` (${c.count} emails)` : ''}   ("${c.subject}")`);
        }
    } else {
        console.log('\nNo status changes this run.');
    }

    // ── Funnel (computed from the projected statuses) ──
    const counts = {}; for (const st of APPLIED_FAMILY) counts[st] = 0;
    for (const st of projected.values()) counts[st] = (counts[st] || 0) + 1;
    const total = APPLIED_FAMILY.reduce((a, s) => a + (counts[s] || 0), 0);
    const replied = counts.acknowledged + counts.replied + counts.assessment + counts.interview + counts.rejected;
    const positive = counts.interview + counts.assessment;
    console.log(`\n═══ CONVERSION FUNNEL${dryRun ? ' (projected)' : ''} ═══`);
    console.log(`  Applied (total):     ${total}`);
    console.log(`  ├─ awaiting reply:   ${counts.applied}`);
    console.log(`  ├─ acknowledged:     ${counts.acknowledged}`);
    console.log(`  ├─ human reply:      ${counts.replied}`);
    console.log(`  ├─ assessment/OA:    ${counts.assessment}`);
    console.log(`  ├─ interview:        ${counts.interview}`);
    console.log(`  └─ rejected:         ${counts.rejected}`);
    const rate = total ? ((replied / total) * 100).toFixed(1) : '0.0';
    const posRate = total ? ((positive / total) * 100).toFixed(1) : '0.0';
    console.log(`  Response rate: ${rate}%   |   Interview+assessment: ${positive} (${posRate}%)`);
}

// ─── CLI ──────────────────────────────────────────────────────────────────
if (require.main === module) {
    const args = process.argv.slice(2);
    const daysArg = args.indexOf('--days');
    const days = daysArg >= 0 ? parseInt(args[daysArg + 1], 10) || 30 : 30;
    const dryRun = args.includes('--dry-run');
    run({ days, dryRun }).then(() => process.exit(process.exitCode || 0)).catch(e => { console.error(e); process.exit(1); });
}

module.exports = { run, classify, normCompany, matchJob };
