// Recruitee submitter.
//
// URL: {company}.recruitee.com/o/{job-slug} (listing)
//      The application form lives on the same page (Recruitee renders it
//      inline) or behind an "Apply for this job" button that scrolls/expands
//      a hidden form panel.
const path = require('path');
const fs = require('fs');
const { getBrowser, randomDelay, trackApplyPost, detectCaptcha, interpretApplyResponse, interpretWithPage, waitForCaptchaClear } = require('./_browser');
const filler = require('./_filler');
const { manualReviewError } = require('./_kit');
const { ensureCvPdf } = require('./_resume');
const profile = require(require('../paths').profilePath);
const faq = require(require('../paths').faqPath);

async function submit(job, tailored) {
    const browser = await getBrowser();
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

    try {
        console.log(`[recruitee] Loading ${job.url}`);
        await page.goto(job.url, { waitUntil: 'networkidle2', timeout: 45000 });
        await randomDelay(1500, 3000);

        // Click the apply CTA if present
        const clicked = await page.evaluate(() => {
            const els = [...document.querySelectorAll('a, button')];
            const t = els.find(el => /apply (for|to)?(\s*this)?\s*job|apply now/i.test((el.textContent || '').trim()) && el.offsetParent !== null);
            if (t) { t.click(); return true; }
            return false;
        }).catch(() => false);
        if (clicked) await randomDelay(2000, 3500);

        await page.waitForSelector('input[type="email"], input[name*="email" i]', { timeout: 15000 }).catch(() => {});

        const firstName = profile.name.split(' ')[0];
        const lastName = profile.name.split(' ').slice(1).join(' ');

        await filler.fillByPattern(page, ['first.?name'], firstName);
        await filler.fillByPattern(page, ['last.?name', 'surname'], lastName);
        await filler.fillByPattern(page, ['^name$', 'full.?name'], profile.name);
        await filler.fillByPattern(page, ['email'], profile.contact.email);
        await filler.fillByPattern(page, ['phone', 'mobile', 'tel'], profile.contact.phone);
        await filler.fillByPattern(page, ['linkedin'], profile.contact.linkedin);
        await filler.fillByPattern(page, ['portfolio', 'website'], profile.contact.portfolio);
        await filler.fillByPattern(page, ['address|location|city'], profile.location || '');

        const cvPath = await ensureCvPdf(job.id);
        if (cvPath) {
            const fis = await page.$$('input[type="file"]');
            for (const fi of fis) {
                const name = await fi.evaluate(el => (el.name || el.id || '').toLowerCase()).catch(() => '');
                if (/cover/.test(name)) continue;
                try { await fi.uploadFile(cvPath); console.log('[recruitee] Uploaded resume'); await randomDelay(1500, 3000); break; } catch {}
            }
        }

        if (tailored && tailored.cover_letter) {
            await page.evaluate((text) => {
                const tas = [...document.querySelectorAll('textarea')];
                let t = tas.find(x => /cover|letter|additional|message|why|motivation/i.test(
                    (x.name || '') + ' ' + (x.placeholder || '') + ' ' + (x.id || '')
                ));
                if (!t && tas.length === 1) t = tas[0];
                if (t) {
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
                    setter.call(t, text);
                    t.dispatchEvent(new Event('input', { bubbles: true }));
                    t.dispatchEvent(new Event('change', { bubbles: true }));
                }
            }, tailored.cover_letter);
        }

        await filler.fillFromQA(page, filler.defaultQAPairs(tailored?.answers, faq));
        await filler.checkRequiredCheckboxes(page);
        const fallback = await filler.fillUnansweredRequired(page);
        if (fallback.filled) {
            console.log(`[recruitee] Defaulted ${fallback.filled} unanswered required field(s):`);
            for (const l of fallback.labels) console.log(`         • ${l}`);
        }
        await randomDelay(1500, 3000);

        let captcha = await detectCaptcha(page);
        if (captcha) {
            const cleared = await waitForCaptchaClear(page, `[recruitee] ${captcha}`);
            if (cleared) captcha = null;
        }
        if (captcha) throw manualReviewError(job, tailored, job.url, `Recruitee blocked by ${captcha}`);

        const trackApply = trackApplyPost(page, { timeoutMs: 45000 });
        const sub = await filler.clickSubmit(page);
        if (!sub) throw manualReviewError(job, tailored, job.url, 'Recruitee: submit button not found');
        const applyResp = await trackApply;
        const interp = await interpretWithPage(applyResp, page);
        if (interp.ok) return { success: true, method: 'recruitee', url: page.url() };
        await saveScreenshot(page, job);
        throw manualReviewError(job, tailored, job.url,
            `Recruitee: ${interp.errors.slice(0, 2).join('; ').slice(0, 200)}`);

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
    if (/\.recruitee\.com/i.test(job.url || '')) return true;
    // Recruitee jobs also publish under custom domains (e.g. careers.bunq.com)
    // — match by source label as a fallback.
    if (job.source === 'recruitee') return true;
    return false;
}

module.exports = { submit, canSubmit };
