// outreach_digest.js — turns the outreach drafts into a 5-minute daily task.
// Builds outreach/TODAY.html: for the newest companies you applied to, one-click LinkedIn people
// searches and a copy button for every ready-to-send message. It does NOT message anyone for you:
// automated LinkedIn messaging violates LinkedIn's terms and is the quickest way to get the account
// restricted, and guessed recruiter email addresses bounce and damage the sending domain.
// (Replies from real recruiters ARE answered automatically: see track_replies.js auto-reply.)
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const DIR = require('./paths').p('outreach');
const SENT = path.join(DIR, '_digest_sent.json');
const PER_DAY = parseInt(process.env.OUTREACH_PER_DAY || '10', 10);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function parse(file) {
    const md = fs.readFileSync(file, 'utf8');
    const title = (md.match(/^# (.+)$/m) || [])[1] || path.basename(file, '.md');
    const job = (md.match(/^Job: (\S+)/m) || [])[1] || '';
    const sections = {};
    for (const part of md.split(/^## /m).slice(1)) {
        const nl = part.indexOf('\n');
        sections[part.slice(0, nl).trim()] = part.slice(nl + 1).trim();
    }
    return { title, job, sections, mtime: fs.statSync(file).mtimeMs };
}

function main() {
    let sent = {};
    try { sent = JSON.parse(fs.readFileSync(SENT, 'utf8')); } catch {}
    const files = fs.readdirSync(DIR).filter(f => f.endsWith('.md') && f !== 'INDEX.md')
        .map(f => ({ f, k: f.replace(/\.md$/, '') }))
        .filter(x => !sent[x.k])
        .map(x => ({ ...x, ...parse(path.join(DIR, x.f)) }))
        .sort((a, b) => b.mtime - a.mtime).slice(0, PER_DAY);
    if (!files.length) { console.log('[digest] nothing new to send today'); return 0; }

    const cards = files.map(c => {
        const links = (c.sections['Find the right people (open each, pick 2-3 real names)'] || '')
            .split('\n').map(l => l.match(/^- (.+?): (https?:\S+)/)).filter(Boolean)
            .map(m => `<a class="btn" target="_blank" href="${esc(m[2])}">${esc(m[1])}</a>`).join(' ');
        const msgs = Object.entries(c.sections).filter(([h]) => /note|message|follow|referral/i.test(h))
            .map(([h, t]) => `<div class="msg"><b>${esc(h)}</b><pre>${esc(t)}</pre><button onclick="navigator.clipboard.writeText(this.previousElementSibling.innerText);this.textContent='Copied'">Copy</button></div>`).join('');
        return `<section><h2>${esc(c.title)}</h2><p><a target="_blank" href="${esc(c.job)}">job posting</a></p><p>${links}</p>${msgs}</section>`;
    }).join('\n');

    const html = `<!doctype html><meta charset="utf-8"><title>Outreach today</title>
<style>body{font:15px system-ui;max-width:860px;margin:2em auto;padding:0 1em;color:#222}section{border:1px solid #ddd;border-radius:8px;padding:1em;margin:1em 0}
.btn{display:inline-block;background:#0a66c2;color:#fff;padding:5px 10px;border-radius:14px;text-decoration:none;margin:2px;font-size:13px}
pre{white-space:pre-wrap;background:#f6f6f6;padding:.7em;border-radius:6px}button{cursor:pointer}</style>
<h1>Outreach today: ${files.length} companies (about 5 minutes)</h1>
<p>For each: open a people search, pick 1-2 real recruiters or team members, paste the message with their first name. Personal, single messages only.</p>
${cards}`;
    fs.writeFileSync(path.join(DIR, 'TODAY.html'), html);
    for (const c of files) sent[c.k] = new Date().toISOString();
    fs.writeFileSync(SENT, JSON.stringify(sent, null, 2));
    console.log(`[digest] wrote outreach/TODAY.html with ${files.length} companies`);
    try { require('./notify').notify(`Outreach ready: ${files.length} companies`, 'Open outreach/TODAY.html in the Job Bot folder (about 5 minutes).'); } catch {}
    return files.length;
}
if (require.main === module) main();
module.exports = { main };
