#!/usr/bin/env node
// READ-ONLY: dump recent Greenhouse "security code" emails (subject/date/body)
// so we can see the real code, its format, and whether the bot grabbed a stale
// message. Does not send anything. Reads the user's own inbox via the same
// IMAP creds the bot already uses.
require('dotenv').config();
const { ImapFlow } = require('imapflow');
const user = process.env.IMAP_USER || process.env.SMTP_USER;
const pass = (process.env.IMAP_PASS || process.env.SMTP_PASS || '').replace(/\s+/g, '');
(async () => {
    const c = new ImapFlow({ host: process.env.IMAP_HOST || 'imap.gmail.com', port: 993, secure: true, auth: { user, pass }, logger: false });
    await c.connect();
    const lock = await c.getMailboxLock('INBOX');
    try {
        const since = new Date(Date.now() - 3 * 3600 * 1000); // last 3h
        const uids = await c.search({ since }, { uid: true });
        uids.sort((a, b) => b - a);
        let shown = 0;
        for (const uid of uids.slice(0, 30)) {
            const m = await c.fetchOne(uid, { envelope: true, bodyParts: ['TEXT', '1'], flags: true }).catch(() => null);
            if (!m) continue;
            const subj = m.envelope?.subject || '';
            const from = (m.envelope?.from || []).map(a => a.address).join(',');
            if (!/greenhouse|wikimedia|security code|verif|application/i.test(subj + ' ' + from)) continue;
            let body = '';
            if (m.bodyParts instanceof Map) { const p = m.bodyParts.get('TEXT') || m.bodyParts.get('1'); if (p) body = p.toString('utf8'); }
            const rawCodes = (subj + ' ' + body).match(/(?<!\d)\d{4,8}(?!\d)/g) || [];
            const stripped = body
                .replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ')
                .replace(/<[^>]+>/g, ' ').replace(/=\r?\n/g, '').replace(/=3D/g, '=').replace(/&[a-z#0-9]+;/gi, ' ')
                .replace(/\s+/g, ' ').trim();
            const visCodes = stripped.match(/(?<![\d#])\d{4,8}(?!\d)/g) || [];
            console.log('────────────────────────────────────');
            console.log('DATE   :', m.envelope?.date);
            console.log('SUBJECT:', subj);
            console.log('NUMBERS(raw,buggy):', rawCodes.join(', '));
            console.log('NUMBERS(visible)  :', visCodes.join(', '));
            console.log('VISIBLE TEXT      :', stripped.slice(0, 500));
            shown++;
        }
        if (!shown) console.log('(no greenhouse/security-code emails in the last 3h)');
    } finally { lock.release(); await c.logout(); }
})().catch(e => { console.error('IMAP error:', e.message); process.exit(1); });
