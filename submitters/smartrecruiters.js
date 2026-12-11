// SmartRecruiters (jobs.smartrecruiters.com) submitter.
//
// Flow:
//   1. Land on jobs.smartrecruiters.com/{company}/{id} (listing).
//   2. Click "I'm Interested" → loads /oneclick-ui/company/{co}/publication/{uuid}.
//   3. oneclick-ui usually renders a real, fillable form, BUT it's frequently
//      gated by DataDome captcha — for headless browsers the body comes back
//      empty with a captcha-delivery iframe.
//   4. When the captcha gate triggers, we bail out with manualReview = true
//      and a paste-ready "manual_submit.txt" kit on disk.
//
// Companies seen so far on SmartRecruiters that gate with DataDome:
//   ServiceNow, Experian, Continental, Visa, LVMH.
const path = require('path');
const fs = require('fs');
const { getBrowser, randomDelay, trackApplyPost, interpretApplyResponse, interpretWithPage, waitForCaptchaClear } = require('./_browser');
const filler = require('./_filler');
const { ensureCvPdf } = require('./_resume');
const profile = require(require('../paths').profilePath);
const faq = require(require('../paths').faqPath);
const { currentRole, yearsExperience } = require('../candidate');

async function submit(job, tailored) {
    const current = currentRole(profile);
    const browser = await getBrowser();
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

    try {
        console.log(`[smartrec] Loading ${job.url}`);
        await page.goto(job.url, { waitUntil: 'networkidle2', timeout: 45000 });
        await randomDelay(1500, 3000);

        // Step 1 — find the oneclick-ui URL from the "I'm Interested" CTA.
        const oneclickHref = await page.evaluate(() => {
            const candidates = [
                ...document.querySelectorAll('a.js-oneclick, a.job-button, a[href*="/oneclick-ui/"]')
            ];
            const hit = candidates.find(a => a.href && /\/oneclick-ui\//i.test(a.href));
            return hit ? hit.href : null;
        }).catch(() => null);

        if (!oneclickHref) {
            // Some templates just show an "Apply Now" with no oneclick. Try a
            // text-based click as a fallback.
            const clicked = await page.evaluate(() => {
                const els = [...document.querySelectorAll('a, button')];
                const t = els.find(el => /^i'?m\s*interested$|^apply(\s*now)?$/i.test(
                    (el.textContent || '').trim()
                ) && el.offsetParent !== null);
                if (t) { t.click(); return true; }
                return false;
            }).catch(() => false);
            if (clicked) await randomDelay(2500, 4000);
        } else {
            console.log(`[smartrec] Going to oneclick-ui: ${oneclickHref}`);
            await page.goto(oneclickHref, { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
            await randomDelay(2000, 3500);
        }

        // Step 2 — bot-gate check. If DataDome / Cloudflare Turnstile blocked
        // the render, give the user a chance to solve it interactively
        // (JOB_BOT_INTERACTIVE=1), otherwise write a manual-submit kit and bail.
        let blocked = await detectBotGate(page);
        if (blocked) {
            const cleared = await waitForCaptchaClear(page, `[smartrec] ${blocked.reason}`);
            if (cleared) {
                // After a successful solve DataDome reloads the page; give it
                // a moment so the real form actually mounts before we fill.
                await randomDelay(2000, 3500);
                blocked = await detectBotGate(page);
            }
        }
        if (blocked) {
            console.log(`[smartrec] ${blocked.reason} — writing manual-submit kit`);
            const kitPath = writeManualKit(job, tailored, oneclickHref || page.url(), blocked.reason);
            const err = new Error(`Manual review required (${blocked.reason}). Apply via real browser.`);
            err.manualReview = true;
            err.manualKitPath = kitPath;
            err.applyUrl = oneclickHref || page.url();
            throw err;
        }

        await page.waitForSelector('input[type="email"], input[name*="email" i], form', { timeout: 20000 }).catch(() => {});

        const firstName = profile.name.split(' ')[0];
        const lastName = profile.name.split(' ').slice(1).join(' ');

        // Standard contact fields
        await filler.fillByPattern(page, ['first.?name'], firstName);
        await filler.fillByPattern(page, ['last.?name', 'surname'], lastName);
        await filler.fillByPattern(page, ['email'], profile.contact.email);
        await filler.fillByPattern(page, ['phone', 'mobile', 'tel'], profile.contact.phone);
        await filler.fillByPattern(page, ['linkedin'], profile.contact.linkedin);
        await filler.fillByPattern(page, ['portfolio', 'website'], profile.contact.portfolio);
        await filler.fillByPattern(page, ['location', 'city', 'address'], profile.location || '');
        await filler.fillByPattern(page, ['current.?(company|employer)'], current.company);
        await filler.fillByPattern(page, ['current.?(title|role)'], current.title);

        // Resume — PDF only, ATS rejects .html
        const cvPath = await ensureCvPdf(job.id);
        if (cvPath) {
            const fileInputs = await page.$$('input[type="file"]');
            for (const fi of fileInputs) {
                const name = await fi.evaluate(el => (el.name || el.id || el.getAttribute('aria-label') || '').toLowerCase()).catch(() => '');
                if (/cover/.test(name)) continue;
                try {
                    await fi.uploadFile(cvPath);
                    console.log('[smartrec] Uploaded resume');
                    await randomDelay(1500, 3000);
                    break;
                } catch {}
            }
        }

        // Cover letter into the most-likely textarea
        if (tailored && tailored.cover_letter) {
            await page.evaluate((text) => {
                const tas = [...document.querySelectorAll('textarea')];
                let t = tas.find(x => /cover|letter|additional|message|why/i.test(
                    (x.name || '') + ' ' + (x.placeholder || '') + ' ' + (x.id || '') + ' ' +
                    (x.getAttribute('aria-label') || '')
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

        // Custom Q&A
        await filler.fillFromQA(page, filler.defaultQAPairs(tailored?.answers, faq));

        await filler.checkRequiredCheckboxes(page);
        const fallback = await filler.fillUnansweredRequired(page);
        if (fallback.filled) {
            console.log(`[smartrec] Defaulted ${fallback.filled} unanswered required field(s):`);
            for (const l of fallback.labels) console.log(`         • ${l}`);
        }
        await randomDelay(1500, 3000);

        const trackApply = trackApplyPost(page, { timeoutMs: 45000 });
        const sub = await filler.clickSubmit(page);
        if (!sub) {
            const err = new Error('SmartRecruiters: submit button not found');
            const kitPath = writeManualKit(job, tailored, oneclickHref || page.url(), 'submit button missing');
            err.manualReview = true;
            err.manualKitPath = kitPath;
            err.applyUrl = oneclickHref || page.url();
            throw err;
        }
        console.log(`[smartrec] Clicked submit (${sub})`);

        const applyResp = await trackApply;
        const interp = await interpretWithPage(applyResp, page);
        if (interp.ok) return { success: true, method: 'smartrecruiters', url: page.url() };
        await saveScreenshot(page, job);
        const kitPath = writeManualKit(job, tailored, oneclickHref || page.url(),
            `SmartRecruiters: ${interp.errors.slice(0, 2).join('; ').slice(0, 100)}`);
        const err = new Error(`SmartRecruiters: ${interp.errors.slice(0, 2).join('; ').slice(0, 200)}`);
        err.manualReview = true;
        err.manualKitPath = kitPath;
        err.applyUrl = oneclickHref || page.url();
        throw err;

    } finally {
        await page.close().catch(() => {});
    }
}

// ─── BOT-GATE DETECTION ──────────────────────────────────────────────────
async function detectBotGate(page) {
    return page.evaluate(() => {
        // Require iframes to be VISIBLE to count as a real gate. DataDome
        // leaves its iframe in the DOM after a successful solve (just
        // hidden) — without this visibility check, the re-check after
        // captcha clearance still flags the page as blocked and the bot
        // writes a manual kit even though the user solved the challenge.
        const isVisible = (el) => {
            if (!el) return false;
            if (el.offsetParent === null) return false;
            const r = el.getBoundingClientRect();
            return r.width > 30 && r.height > 30;
        };
        const bodyText = (document.body?.innerText || '').trim();
        const iframes = [...document.querySelectorAll('iframe')];
        for (const f of iframes) {
            if (!isVisible(f)) continue;
            const src = f.src || '';
            if (/captcha-delivery\.com/i.test(src)) return { reason: 'DataDome captcha' };
            if (/challenges\.cloudflare\.com|turnstile/i.test(src)) return { reason: 'Cloudflare Turnstile' };
            if (/akamai|aks-?bot/i.test(src)) return { reason: 'Akamai bot manager' };
            if (/perimeterx|px-cdn/i.test(src)) return { reason: 'PerimeterX' };
        }
        const inputs = document.querySelectorAll('input:not([type="hidden"])').length;
        if (bodyText.length < 50 && inputs === 0) {
            return { reason: 'Empty render (likely bot-gated)' };
        }
        return null;
    }).catch(() => null);
}

// ─── MANUAL SUBMIT KIT ───────────────────────────────────────────────────
function writeManualKit(job, tailored, applyUrl, blockReason) {
    const dir = path.resolve(require('../paths').p('output'), String(job.id));
    fs.mkdirSync(dir, { recursive: true });
    const kitPath = path.join(dir, 'manual_submit.txt');
    const a = (tailored && tailored.answers) || {};
    const current = currentRole(profile);

    const lines = [
        '═══════════════════════════════════════════════════════════════════',
        `  MANUAL SUBMIT KIT — apply this one yourself`,
        `  Reason: ${blockReason} blocked the headless browser`,
        '═══════════════════════════════════════════════════════════════════',
        '',
        `Job:      ${job.title}`,
        `Company:  ${job.company}`,
        `Source:   ${job.source}`,
        `Score:    ${job.score}`,
        '',
        `APPLY URL (open this in your real browser):`,
        `  ${applyUrl}`,
        '',
        '─── PASTE-READY ANSWERS ───────────────────────────────────────────',
        `Full name:               ${profile.name}`,
        `Email:                   ${profile.contact.email}`,
        `Phone:                   ${profile.contact.phone}`,
        `LinkedIn:                ${profile.contact.linkedin}`,
        `Portfolio:               ${profile.contact.portfolio}`,
        `Location:                ${profile.location || ''}`,
        `Country:                 ${profile.country || ''}`,
        `Current company:         ${current.company}`,
        `Current title:           ${current.title}`,
        `Years of experience:     ${yearsExperience(profile)}`,
        '',
        `Why this company:        ${a.why_this_company || '(see faq.json)'}`,
        '',
        `Why this role:           ${a.why_this_role || '(see faq.json)'}`,
        '',
        `Greatest strength:       ${a.greatest_strength || '(see faq.json)'}`,
        '',
        `Salary expectation:      ${a.salary_expectation || faq.salary_expectation_usd_yearly}`,
        `Notice period:           ${a.notice_period || faq.notice_period}`,
        `Work authorization:      ${a.work_authorization || faq.work_authorization}`,
        `Timezone overlap:        ${a.timezone_overlap || faq.timezone_overlap}`,
        `How did you hear:        ${a.how_did_you_hear_about_us || faq.how_did_you_hear_about_us}`,
        '',
        '─── COVER LETTER (paste into "additional info") ───────────────────',
        '',
        (tailored && tailored.cover_letter) || '(no cover letter generated)',
        '',
        '─── FILES TO ATTACH ───────────────────────────────────────────────',
        `CV (HTML — Ctrl+P → Save as PDF first):`,
        `  ${path.join(dir, 'cv.html')}`,
        `Cover letter (Markdown):`,
        `  ${path.join(dir, 'cover_letter.md')}`,
        '',
    ].join('\n');

    fs.writeFileSync(kitPath, lines, 'utf8');
    console.log(`[smartrec] Manual submit kit → ${kitPath}`);
    return kitPath;
}

async function saveScreenshot(page, job) {
    try {
        const dir = path.resolve(require('../paths').p('output'), String(job.id));
        fs.mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: path.join(dir, 'submit_error.png'), fullPage: true });
    } catch {}
}

function canSubmit(job) {
    return /smartrecruiters\.com/i.test(job.url || '');
}

module.exports = { submit, canSubmit };
