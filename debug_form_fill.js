#!/usr/bin/env node
// debug_form_fill.js — provider-agnostic READ-ONLY fill check. Loads any ATS
// apply form, runs the GENERIC fillers (the combobox machinery I changed),
// uploads the résumé, and reports which required fields remain :invalid.
// It NEVER clicks submit; submit-y POSTs are aborted as a backstop. Used to
// confirm the combobox fixes generalize to Lever/Ashby without real submits.
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());
const fs = require('fs');
const filler = require('./submitters/_filler');
const profile = require('./profile.json');
const faq = require('./faq.json');
let answers = {}; try { answers = JSON.parse(fs.readFileSync('./output/63826/answers.json', 'utf8')); } catch {}

let url = process.argv[2];
if (!url) { console.error('usage: node debug_form_fill.js <apply-url>'); process.exit(1); }
if (/lever\.co/.test(url) && !/\/apply\b/.test(url)) url += '/apply'; // Lever form lives at /apply

(async () => {
    const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox', '--lang=en-US,en'] });
    try {
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
        await page.setRequestInterception(true);
        page.on('request', (req) => {
            // Don't abort graphql — Ashby loads its form/options over it. Only
            // block the actual application submit endpoints (we never click
            // submit here anyway; this is just a backstop).
            if (req.method() === 'POST' && /\/apply\b|\/applications?\b|\/embed\/[^/]+\/jobs\/\d+|\/submit\b/i.test(req.url())) return req.abort();
            req.continue();
        });
        console.log('[fill] loading', url);
        await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 });
        await new Promise(r => setTimeout(r, 3500));

        // Some Ashby/Lever pages show the form only after an "Apply" click.
        await page.evaluate(() => {
            const b = [...document.querySelectorAll('button, a')].find(x => /^apply(\s|$)|apply now|apply for/i.test((x.textContent || '').trim()) && x.offsetParent !== null);
            if (b) b.click();
        }).catch(() => {});
        await new Promise(r => setTimeout(r, 2000));

        const first = profile.name.split(' ')[0], last = profile.name.split(' ').slice(1).join(' ');
        await filler.fillByPattern(page, ['^first.?name$|given.?name'], first);
        await filler.fillByPattern(page, ['^last.?name$|family.?name|surname'], last);
        await filler.fillByPattern(page, ['full.?name|^name$'], profile.name);
        await filler.fillByPattern(page, ['^email$|email.?address'], profile.contact.email);
        await filler.fillByPattern(page, ['^phone$|mobile|^tel$'], profile.contact.phone);
        await filler.fillByPattern(page, ['linkedin'], profile.contact.linkedin);
        try { const fi = await page.$('input[type="file"]'); if (fi) { await fi.uploadFile(require('path').resolve('./output/63826/cv.pdf')); await new Promise(r => setTimeout(r, 2500)); console.log('[fill] uploaded résumé'); } } catch {}

        await filler.fillFromQA(page, filler.defaultQAPairs(answers, faq));
        await filler.checkRequiredCheckboxes(page);
        const fb = await filler.fillUnansweredRequired(page);
        const rc = await filler.fillRemainingRequiredComboboxes(page);
        console.log(`[fill] fallback=${fb.filled}  remaining-combobox-sweep=${rc.filled}`);

        await new Promise(r => setTimeout(r, 800));
        const report = await page.evaluate(() => {
            const lblOf = (el) => { let p = el.parentElement; for (let i = 0; i < 8 && p; i++) { const l = p.querySelector('label,legend,[class*="label"]'); if (l && (l.textContent || '').trim()) return l.textContent.replace(/\s+/g, ' ').trim().slice(0, 55); p = p.parentElement; } return ''; };
            const ctrls = document.querySelectorAll('input,select,textarea');
            let totalFields = 0; for (const e of ctrls) { const t = (e.type || '').toLowerCase(); if (['hidden', 'submit', 'button'].includes(t)) continue; if (e.offsetParent !== null) totalFields++; }
            const invalid = [...document.querySelectorAll('input:invalid, select:invalid, textarea:invalid')].map(e => ({ label: lblOf(e), cls: (e.className || '').toString().slice(0, 35), val: (e.value || '').slice(0, 18) }));
            return { totalFields, invalid };
        });
        console.log(`[fill] visible form fields: ${report.totalFields}`);
        console.log(`[fill] INVALID required fields blocking submit (${report.invalid.length}):`);
        for (const f of report.invalid) console.log(`   • "${f.label}" val="${f.val}" cls="${f.cls}"`);
        if (!report.totalFields) console.log('[fill] (no form fields found — the apply form may need a different URL or gating click)');
    } catch (e) { console.error('[fill] error:', e.message); } finally { await browser.close(); }
})();
