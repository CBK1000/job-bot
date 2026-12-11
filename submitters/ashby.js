// Ashby (jobs.ashbyhq.com) submitter.
//
// URL shape:
//   Listing:    https://jobs.ashbyhq.com/{company}/{uuid}
//   Form:       https://jobs.ashbyhq.com/{company}/{uuid}/application
//
// The listing page renders the JD + an Apply CTA that routes to /application.
// Ashby is a React SPA — inputs are not inside a <form> element, so the
// generic heuristic occasionally misses them. We wait for the SPA to mount
// then drive the standard contact fields by name/aria-label.
const path = require('path');
const fs = require('fs');
const { getBrowser, randomDelay, trackApplyPost, detectCaptcha, interpretApplyResponse, interpretWithPage, waitForCaptchaClear } = require('./_browser');
const filler = require('./_filler');
const { manualReviewError } = require('./_kit');
const { ensureCvPdf } = require('./_resume');
const { fillWithLLM } = require('./_llm_answer');
const { handleEmailVerification } = require('./_email_verify');
const profile = require(require('../paths').profilePath);
const faq = require(require('../paths').faqPath);

const APPLICATION_RE = /jobs\.ashbyhq\.com\/[^/]+\/[a-f0-9-]+/i;

async function submit(job, tailored) {
    const browser = await getBrowser();
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

    try {
        // Navigate straight to the application form if the URL looks like a
        // bare listing URL.
        let target = job.url;
        if (APPLICATION_RE.test(target) && !/\/application\b/i.test(target)) {
            target = target.replace(/\/?$/, '/application');
        }
        console.log(`[ashby] Loading ${target}`);
        await page.goto(target, { waitUntil: 'networkidle2', timeout: 45000 });
        await randomDelay(1500, 3000);

        // Wait for the form to hydrate (inputs may live outside a <form>).
        await page.waitForSelector(
            'input[type="email"], input[name="_systemfield_email"], input[aria-label*="Email" i]',
            { timeout: 20000 }
        ).catch(() => {});

        const firstName = profile.name.split(' ')[0];
        const lastName = profile.name.split(' ').slice(1).join(' ');

        // Ashby standard fields by aria-label / name / autocomplete.
        await filler.fillByPattern(page, ['_systemfield_name', '^name$', 'full.?name', 'aria-label.*name'], profile.name);
        await filler.fillByPattern(page, ['first.?name', '_systemfield_first'], firstName);
        await filler.fillByPattern(page, ['last.?name', '_systemfield_last', 'surname'], lastName);
        await filler.fillByPattern(page, ['email', '_systemfield_email'], profile.contact.email);
        await filler.fillByPattern(page, ['phone', 'tel', 'mobile', '_systemfield_phone'], profile.contact.phone);
        await filler.fillByPattern(page, ['linkedin', '_systemfield_linkedin'], profile.contact.linkedin);
        await filler.fillByPattern(page, ['portfolio', 'website', 'personal.?(site|url)', '_systemfield_website'], profile.contact.portfolio);
        await filler.fillByPattern(page, ['^github', 'github\\.com'], profile.contact.github || '');
        // Location on Ashby is a Google-Places-style autocomplete — typing text
        // alone never commits a value, so Ashby rejects with "Missing entry:
        // Location" (which also blocks submit → "no response captured"). Type
        // the city and press Enter to select the first suggestion, like the
        // Greenhouse Location field.
        try {
            const locSel = await page.evaluate(() => {
                const labOf = (i) => ((i.getAttribute('aria-label') || '') + ' ' + (i.name || '') + ' ' + (i.placeholder || '') + ' ' + (i.id || '')).toLowerCase();
                const inputs = [...document.querySelectorAll('input:not([type=hidden]):not([type=file]):not([type=checkbox]):not([type=radio])')].filter(i => i.offsetParent !== null);
                let m = inputs.find(i => /\blocation\b|^city$|current.{0,5}location|where.{0,10}(located|based)/.test(labOf(i)));
                if (!m) {
                    for (const l of document.querySelectorAll('label')) {
                        if (/\blocation\b|^\s*city\b/i.test(l.textContent || '')) {
                            const inp = l.querySelector('input') || (l.htmlFor && document.getElementById(l.htmlFor)) || (l.parentElement && l.parentElement.querySelector('input'));
                            if (inp && inp.offsetParent !== null) { m = inp; break; }
                        }
                    }
                }
                if (m) { m.setAttribute('data-jb-loc', '1'); return true; }
                return false;
            });
            if (locSel) {
                await page.focus('[data-jb-loc="1"]').catch(() => {});
                await page.type('[data-jb-loc="1"]', (profile.location || '').split(',')[0].trim() || 'City', { delay: 70 });
                await randomDelay(1300, 1900);
                await page.keyboard.press('Enter').catch(() => {});
                await randomDelay(300, 600);
                console.log('[ashby] Location: typed city + Enter (autocomplete)');
            }
        } catch (e) { console.log('[ashby] Location fill error: ' + e.message.slice(0, 60)); }

        // Resume upload — Ashby usually exposes a hidden file input next to the
        // visible drop zone. Try the typical selectors first.
        // PDF only — ATS resume parsers reject .html.
        const cvPath = await ensureCvPdf(job.id);
        if (cvPath) {
            const fileInputs = await page.$$('input[type="file"]');
            for (const fi of fileInputs) {
                const name = await fi.evaluate(el => (el.name || el.id || el.getAttribute('aria-label') || '').toLowerCase()).catch(() => '');
                if (name && /cover/.test(name)) continue;
                try {
                    await fi.uploadFile(cvPath);
                    console.log('[ashby] Uploaded resume');
                    await randomDelay(1500, 3000);
                    break;
                } catch {}
            }
        }

        // Cover letter — Ashby often has a "_systemfield_introductionMessage" textarea
        if (tailored && tailored.cover_letter) {
            const coverFilled = await page.evaluate((text) => {
                const tas = [...document.querySelectorAll('textarea')];
                // Prefer one named/aria-labeled for cover letter / intro / additional
                let target = tas.find(t => /cover|letter|introduction|message|additional|why/i.test(
                    (t.name || '') + ' ' + (t.placeholder || '') + ' ' + (t.id || '') + ' ' +
                    (t.getAttribute('aria-label') || '')
                ));
                if (!target && tas.length === 1) target = tas[0];
                if (target) {
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
                    setter.call(target, text);
                    target.dispatchEvent(new Event('input', { bubbles: true }));
                    target.dispatchEvent(new Event('change', { bubbles: true }));
                    return true;
                }
                return false;
            }, tailored.cover_letter);
            if (coverFilled) console.log('[ashby] Filled cover letter');
        }

        // Custom Q&A
        await filler.fillFromQA(page, filler.defaultQAPairs(tailored?.answers, faq));

        // Yes/No toggle buttons (not inputs, so the filters above never see them)
        try {
            const yn = await require('./_yesno').fillYesNoButtons(page);
            if (yn.asked) console.log(`[ashby] Yes/No buttons: answered ${yn.filled}/${yn.asked}`);
            for (const l of yn.labels) console.log(`         • ${l}`);
        } catch (e) { console.log('[ashby] Yes/No fill error: ' + e.message.slice(0, 80)); }

        // Required checkboxes
        const checked = await filler.checkRequiredCheckboxes(page);
        if (checked) console.log(`[ashby] Checked ${checked} required checkbox(es)`);

        // LLM answerer for the long-tail required questions the pattern
        // fillers missed.
        try {
            const llm = await fillWithLLM(page, { job, profile });
            if (llm.asked > 0) {
                console.log(`[ashby] LLM answered ${llm.filled}/${llm.asked} required field(s):`);
                for (const l of llm.labels) console.log(`         • ${l}`);
            }
        } catch (e) {
            console.log(`[ashby] LLM fill failed: ${e.message.slice(0, 100)}`);
        }

        // Catch-all heuristic for whatever the LLM left behind.
        const fallback = await filler.fillUnansweredRequired(page);
        if (fallback.filled) {
            console.log(`[ashby] Defaulted ${fallback.filled} unanswered required field(s):`);
            for (const l of fallback.labels) console.log(`         • ${l}`);
        }

        // Final catch-all: select a sane default in any required combobox the
        // QA + LLM passes left empty (type+Enter commits react-select's hidden
        // requiredInput so native validation passes instead of blocking submit).
        const remainingCombos = await filler.fillRemainingRequiredComboboxes(page);
        if (remainingCombos.filled) {
            console.log(`[ashby] Filled ${remainingCombos.filled} remaining required combobox(es): ${remainingCombos.labels.join(' | ')}`);
        }

        await randomDelay(1500, 3000);

        let captcha = await detectCaptcha(page);
        if (captcha) {
            const cleared = await waitForCaptchaClear(page, `[ashby] ${captcha}`);
            if (cleared) captcha = null;
        }
        if (captcha) {
            throw manualReviewError(job, tailored, target, `Ashby blocked by ${captcha}`);
        }

        const trackApply = trackApplyPost(page, { timeoutMs: 180000 });
        const sub = await filler.clickSubmit(page);
        if (!sub) throw manualReviewError(job, tailored, target, 'Ashby: submit button not found');
        console.log(`[ashby] Clicked submit (${sub})`);

        // Some Ashby orgs gate final submission on an email verification
        // code. handleEmailVerification no-ops if no code-entry UI appears.
        const verify = await handleEmailVerification(page, {
            hint: job.company || '',
            detectTimeoutMs: 12000,
            fetchTimeoutMs: 90000,
        }).catch(e => ({ handled: false, error: e.message }));
        if (verify.handled) {
            if (verify.success) console.log(`[ashby] Email verification complete (code: ${verify.code})`);
            else console.log(`[ashby] Email verification step failed: ${verify.error}`);
        }

        const applyResp = await trackApply;
        const interp = await interpretWithPage(applyResp, page);
        if (interp.ok) {
            console.log(`[ashby] Submission confirmed via response body`);
            return { success: true, method: 'ashby', url: page.url() };
        }
        await saveScreenshot(page, job);
        throw manualReviewError(job, tailored, target,
            `Ashby: ${interp.errors.slice(0, 2).join('; ').slice(0, 200)}`);

    } finally {
        await page.close().catch(() => {});
    }
}

async function saveScreenshot(page, job) {
    try {
        const dir = path.resolve(require('../paths').p('output'), String(job.id));
        fs.mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: path.join(dir, 'submit_error.png'), fullPage: true });
    } catch {}
}

function canSubmit(job) {
    return /jobs\.ashbyhq\.com|ashbyhq\.com/i.test(job.url || '');
}

module.exports = { submit, canSubmit };
