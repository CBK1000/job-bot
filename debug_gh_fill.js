#!/usr/bin/env node
// debug_gh_fill.js — fill dry-run. Loads a live Greenhouse remix form, runs
// the REAL filler sequence (same calls greenhouse.js uses, minus the LLM
// step), then reports which required fields ended up filled. It NEVER clicks
// submit and BLOCKS any apply/submit POST as a backstop — no application is
// ever created. Use to verify combobox/timezone/location fixes safely.
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());
const fs = require('fs');
const filler = require('./submitters/_filler');
const profile = require('./profile.json');
const faq = require('./faq.json');

const url = process.argv[2] || 'https://job-boards.greenhouse.io/embed/job_app?for=wikimedia&token=7946461';
let answers = {};
try { answers = JSON.parse(fs.readFileSync('./output/63826/answers.json', 'utf8')); } catch {}
const submitPosts = [];
const doSubmit = process.argv.includes('--submit'); // fill + click submit, but ABORT the POST

(async () => {
    const browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled', '--lang=en-US,en'],
    });
    try {
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
        await page.setRequestInterception(true);
        let phase = 'fill';
        page.on('request', (req) => {
            if (req.method() === 'POST') {
                const u = req.url();
                submitPosts.push({ phase, url: u, pd: (req.postData() || '').slice(0, 140) });
                // During fill, abort only obvious apply endpoints (so option-load
                // POSTs still work). During submit, abort EVERY POST so nothing
                // can possibly be sent to the employer.
                if (phase === 'submit' || /\/apply|\/applications?|graphql|submit|candidate/i.test(u)) {
                    return req.abort();
                }
            }
            req.continue();
        });
        console.log('[dry] loading', url);
        await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 });
        await new Promise(r => setTimeout(r, 3500));

        const first = profile.name.split(' ')[0];
        const last = profile.name.split(' ').slice(1).join(' ');

        // ── mirror greenhouse.js fill order (no LLM, no submit) ──
        await filler.fillBySelector(page, '#first_name, input[name="job_application[first_name]"], input[name="first_name"]', first);
        await filler.fillBySelector(page, '#last_name, input[name="last_name"]', last);
        await filler.fillBySelector(page, '#email, input[type="email"]', profile.contact.email);
        await filler.fillBySelector(page, '#phone, input[type="tel"]', profile.contact.phone);
        // Upload résumé (mirror greenhouse.js) so the form can fully validate.
        try {
            const fileInput = await page.$('input[type="file"]');
            if (fileInput) { await fileInput.uploadFile(require('path').resolve('./output/63826/cv.pdf')); await new Promise(r => setTimeout(r, 2500)); console.log('[dry] uploaded résumé'); }
            else console.log('[dry] no file input found for résumé');
        } catch (e) { console.log('[dry] résumé upload failed:', e.message); }
        await filler.fillByPattern(page, ['^first.?name$|given.?name'], first);
        await filler.fillByPattern(page, ['preferred.{0,5}first.?name|preferred.{0,5}name'], first);
        await filler.fillByPattern(page, ['^last.?name$|family.?name|surname'], last);
        await filler.fillByPattern(page, ['linkedin'], profile.contact.linkedin);

        await filler.fillFromQA(page, filler.defaultQAPairs(answers, faq));

        await filler.fillAllByLabel(page, '^first.?name|given.?name', first);
        await filler.fillAllByLabel(page, '^last.?name|family.?name|surname', last);
        await filler.fillAllByLabel(page, '^email|email.{0,5}address', profile.contact.email);
        await filler.checkRequiredCheckboxes(page);
        const fb = await filler.fillUnansweredRequired(page);
        console.log('[dry] fallback filled:', fb.filled, fb.labels.slice(0, 8));
        const rc = await filler.fillRemainingRequiredComboboxes(page);
        console.log('[dry] remaining-combobox sweep:', rc.filled, 'filled —', rc.labels);

        await new Promise(r => setTimeout(r, 800));

        // ── report required-field completion (no submit) ──
        const report = await page.evaluate(() => {
            const lblOf = (el) => {
                let c = el.parentElement;
                for (let i = 0; i < 8 && c; i++) { const l = c.querySelector('label,legend,[class*="label"]'); if (l && (l.textContent||'').trim()) return l.textContent.replace(/\s+/g,' ').trim().slice(0,60); c = c.parentElement; }
                return '';
            };
            const out = { textFilled: [], textEmpty: [], comboFilled: [], comboEmpty: [] };
            // Required plain text inputs (exclude combobox internals)
            for (const el of document.querySelectorAll('input.input__single-line, input[type="tel"], textarea')) {
                if (el.offsetParent === null) continue;
                const req = el.required || el.getAttribute('aria-required') === 'true' || /\*/.test(lblOf(el));
                if (!req) continue;
                const rec = `${lblOf(el)} = "${(el.value||'').slice(0,24)}"`;
                (el.value && el.value.trim() ? out.textFilled : out.textEmpty).push(rec);
            }
            // Comboboxes: filled iff a .select__single-value is shown
            for (const ctl of document.querySelectorAll('[class*="select__control"]')) {
                if (ctl.offsetParent === null) continue;
                const req = /\*/.test(lblOf(ctl)) || !!ctl.querySelector('[class*="requiredInput"]') ;
                const sv = ctl.querySelector('[class*="single-value"]');
                const rec = `${lblOf(ctl)} = "${sv ? sv.textContent.replace(/\s+/g,' ').trim().slice(0,28) : ''}"`;
                if (!req && !sv) continue;
                (sv ? out.comboFilled : out.comboEmpty).push(rec);
            }
            return out;
        });

        const line = (a) => a.length ? '\n   - ' + a.join('\n   - ') : ' (none)';
        console.log('\n================ REQUIRED-FIELD COMPLETION (no submit) ================');
        console.log(`\nTEXT filled (${report.textFilled.length}):` + line(report.textFilled));
        console.log(`\nTEXT still EMPTY (${report.textEmpty.length}):` + line(report.textEmpty));
        console.log(`\nCOMBOBOX filled (${report.comboFilled.length}):` + line(report.comboFilled));
        console.log(`\nCOMBOBOX still EMPTY (${report.comboEmpty.length}):` + line(report.comboEmpty));
        await page.screenshot({ path: 'debug_gh_fill.png', fullPage: true }).catch(() => {});

        if (doSubmit) {
            console.log('\n[dry] SUBMIT PHASE: every POST is now ABORTED — no application can be created. Capturing endpoints + post-submit state...');
            submitPosts.length = 0;
            const invalids = await page.evaluate(() => {
                const lblOf = (el) => { let p = el.parentElement; for (let i = 0; i < 8 && p; i++) { const l = p.querySelector('label,legend,[class*="label"]'); if (l && (l.textContent || '').trim()) return l.textContent.replace(/\s+/g, ' ').trim().slice(0, 55); p = p.parentElement; } return ''; };
                return [...document.querySelectorAll('input:invalid, select:invalid, textarea:invalid')].map(e => ({ label: lblOf(e), cls: (e.className || '').toString().slice(0, 45), val: (e.value || '').slice(0, 20) }));
            });
            console.log(`[dry] INVALID fields blocking submit (${invalids.length}):`);
            for (const f of invalids) console.log(`   • "${f.label}" val="${f.val}" cls="${f.cls}"`);
            phase = 'submit';
            const btn = await filler.clickSubmit(page);
            console.log('[dry] clickSubmit returned:', btn);
            await new Promise(r => setTimeout(r, 6000));
            console.log(`\n=========== POST attempts during submit (ALL aborted) ===========`);
            if (!submitPosts.length) console.log('   (no POST attempted — submit was BLOCKED client-side; the form did NOT try to send)');
            for (const p of submitPosts) console.log(`   → ${p.url}\n     body: ${p.pd}`);
            const after = await page.evaluate(() => ({
                hasForm: !!document.querySelector('input.input__single-line, [class*="select__control"]'),
                err: (document.body.innerText.match(/please .{0,40}(complete|fill|select|enter)|is required|invalid/i) || [])[0] || '',
                bodyText: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 300),
            }));
            console.log('\n[dry] post-submit: application form still present =', after.hasForm);
            if (after.err) console.log('[dry] validation message on page:', after.err);
            console.log('[dry] page text:', after.bodyText);
            await page.screenshot({ path: 'debug_gh_after_submit.png', fullPage: true }).catch(() => {});
        }
    } catch (e) {
        console.error('[dry] error:', e.message);
    } finally {
        await browser.close();
    }
})();
