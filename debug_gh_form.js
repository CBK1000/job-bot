#!/usr/bin/env node
// debug_gh_form.js — READ-ONLY diagnostic. Loads a live Greenhouse v3 apply
// form and dumps its field structure so we can see why required comboboxes
// won't fill. It NEVER types into or submits the form, and it aborts any
// apply/submit POST as a backstop. Safe to run against a real posting.
//
// Usage: node debug_gh_form.js "<apply-url>"
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());
const fs = require('fs');

const url = process.argv[2] || 'https://job-boards.greenhouse.io/embed/job_app?for=wikimedia&token=7946461';

(async () => {
    const browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled', '--lang=en-US,en'],
    });
    try {
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

        // Backstop: physically block any apply/submit POST so this probe can
        // never create an application even if some script tries.
        await page.setRequestInterception(true);
        page.on('request', (req) => {
            const u = req.url();
            if (req.method() === 'POST' && /\/apply|\/applications?|graphql|submit/i.test(u)) {
                console.log('[probe] BLOCKED POST →', u.slice(0, 80));
                return req.abort();
            }
            req.continue();
        });

        console.log('[probe] loading', url);
        const resp = await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 });
        console.log('[probe] HTTP', resp && resp.status());
        await new Promise(r => setTimeout(r, 3500)); // let React mount

        const dump = await page.evaluate(() => {
            const getLabel = (el) => {
                if (el.labels && el.labels[0]) return (el.labels[0].textContent || '').trim();
                const lb = el.getAttribute('aria-labelledby');
                if (lb) { const r = lb.split(/\s+/).map(id => document.getElementById(id)).filter(Boolean); if (r.length) return r.map(x => x.textContent).join(' ').trim(); }
                let c = el.parentElement;
                for (let i = 0; i < 6 && c; i++) {
                    if (c.matches && c.matches('.field,.form-group,.question,.application-question,[class*="question"],[class*="field"],[class*="select__"],fieldset,[role="group"]')) {
                        const l = c.querySelector('label,legend,[class*="label"]'); if (l) return (l.textContent || '').trim();
                    }
                    c = c.parentElement;
                }
                return '';
            };
            const vis = (el) => el.offsetParent !== null;
            const fields = [];
            for (const el of document.querySelectorAll('input,textarea,select,[role="combobox"]')) {
                const type = (el.getAttribute('type') || '').toLowerCase();
                if (['hidden', 'submit', 'button'].includes(type)) continue;
                if (!vis(el)) continue;
                fields.push({
                    tag: el.tagName.toLowerCase(),
                    type,
                    role: el.getAttribute('role') || '',
                    name: el.getAttribute('name') || '',
                    id: el.id || '',
                    required: el.required || el.getAttribute('aria-required') === 'true',
                    ariaHasPopup: el.getAttribute('aria-haspopup') || '',
                    ariaExpanded: el.getAttribute('aria-expanded') || '',
                    ariaAutocomplete: el.getAttribute('aria-autocomplete') || '',
                    ariaControls: el.getAttribute('aria-controls') || '',
                    cls: (el.className || '').toString().slice(0, 60),
                    label: getLabel(el).replace(/\s+/g, ' ').slice(0, 70),
                    value: (el.value || '').slice(0, 30),
                    optionCount: el.tagName === 'SELECT' ? el.options.length : undefined,
                });
            }
            return {
                title: document.title,
                bodyTextStart: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 150),
                selectControls: document.querySelectorAll('[class*="select__control"]').length,
                reactSelect: document.querySelectorAll('[class*="react-select"]').length,
                comboRole: document.querySelectorAll('[role="combobox"]').length,
                nativeSelects: document.querySelectorAll('select').length,
                fields,
            };
        });

        fs.writeFileSync('debug_gh_dump.json', JSON.stringify(dump, null, 2));
        console.log('\n[probe] title:', dump.title);
        console.log('[probe] body starts:', dump.bodyTextStart);
        console.log(`[probe] combobox markers: select__control=${dump.selectControls} react-select=${dump.reactSelect} role=combobox=${dump.comboRole} nativeSelect=${dump.nativeSelects}`);
        console.log(`[probe] ${dump.fields.length} visible fields:\n`);
        for (const f of dump.fields) {
            const combo = f.role === 'combobox' || /select__control|react-select/.test(f.cls) || f.ariaHasPopup || f.ariaExpanded !== '';
            console.log(`  ${f.required ? 'REQ' : '   '} [${f.tag}/${f.type || f.role || '?'}]${combo ? ' (COMBO)' : ''} "${f.label || '(no label)'}" name="${f.name}" controls="${f.ariaControls}" cls="${f.cls}"`);
        }
    } catch (e) {
        console.error('[probe] error:', e.message);
    } finally {
        await browser.close();
    }
})();
