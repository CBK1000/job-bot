// auto_reply.js — answers a real recruiter's interview/scheduling email within minutes.
// Only fires for category 'interview' from a human-looking sender (not no-reply / ATS robots), once
// per email, max AUTO_REPLY_MAX per day. Content is deliberately plain and truthful: it confirms
// interest and asks for options, it makes no commitments about dates, salary or relocation.
// Disable with AUTO_REPLY=0.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const LOG = require('./paths').p('logs', 'auto-replies.json');
const profile = require(require('./paths').profilePath);
const MAX = parseInt(process.env.AUTO_REPLY_MAX || '8', 10);
const ROBOT = /no-?reply|do-?not-?reply|donotreply|notifications?@|mailer-daemon|calendar-notification|@(.*\.)?(greenhouse|greenhouse-mail|grnh|lever|ashbyhq|workday|myworkday|icims|smartrecruiters|workable|jobvite)\./i;

function load() { try { return JSON.parse(fs.readFileSync(LOG, 'utf8')); } catch { return { sent: {} }; } }

function body(company, title, firstName) {
    const name = (profile.name || '').split(' ').slice(0, 3).join(' ');
    return `Hi${firstName ? ' ' + firstName : ''},

Thank you for getting in touch about the ${title} role${company ? ' at ' + company : ''}. I am very interested and happy to speak.

I am based in ${profile.location || 'my location'} and work remotely. Please send over a few time options, or a scheduling link, and I will confirm quickly. If there is anything to prepare beforehand, let me know.

Best regards,
${name}
${profile.contact && profile.contact.phone ? profile.contact.phone : ''}${profile.contact && profile.contact.linkedin ? '\n' + profile.contact.linkedin : ''}`;
}

async function maybeReply(em, job) {
    try {
        if (process.env.AUTO_REPLY === '0') return false;
        if (!em.fromAddr || ROBOT.test(em.fromAddr)) return false;
        if (em.date && Date.now() - new Date(em.date).getTime() > 3 * 24 * 3600 * 1000) return false; // never answer old mail
        // Never reply to ourselves (our own alert mail would loop) and never to a mismatched company.
        const mine = [process.env.SMTP_USER, process.env.IMAP_USER, process.env.ALERT_EMAIL_TO, profile.contact && profile.contact.email]
            .filter(Boolean).map(x => String(x).toLowerCase());
        if (mine.includes(String(em.fromAddr).toLowerCase())) return false;
        const co = String((job && job.company) || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const hay = ((em.subject || '') + ' ' + (em.body || '') + ' ' + em.fromAddr).toLowerCase().replace(/[^a-z0-9]/g, '');
        if (co.length >= 3 && !hay.includes(co)) return false; // email does not mention the matched company
        const mailer = require('./mailer');
        if (!mailer.configured()) return false;
        const st = load();
        const today = new Date().toISOString().slice(0, 10);
        if (st.sent[em.uidKey]) return false;
        if (Object.values(st.sent).filter(v => v.date === today).length >= MAX) return false;
        const first = (em.fromName || '').split(/\s+/)[0].replace(/[^A-Za-z-]/g, '');
        const subject = /^re:/i.test(em.subject || '') ? em.subject : 'Re: ' + (em.subject || 'Your message');
        await mailer.sendMail({ to: em.fromAddr, subject, text: body(job && job.company, job && job.title, first) });
        st.sent[em.uidKey] = { date: today, to: em.fromAddr, company: job && job.company, at: new Date().toISOString() };
        fs.mkdirSync(path.dirname(LOG), { recursive: true });
        fs.writeFileSync(LOG, JSON.stringify(st, null, 2));
        try { require('./notify').notify(`Auto-replied: ${job && job.company}`, `Sent a confirmation to ${em.fromAddr}. Check your inbox and book the slot.`); } catch {}
        return true;
    } catch (e) { console.log('[auto-reply] failed: ' + String(e.message).slice(0, 100)); return false; }
}

module.exports = { maybeReply, body, ROBOT };
